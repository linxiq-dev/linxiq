// Read-only Explorer projection. The editable directory is kept separate from this CFAPI root.
#define NOMINMAX
#define _WIN32_WINNT 0x0A00
#include <windows.h>
#include <cfapi.h>
#include <winhttp.h>
#include <shlobj.h>
#include <algorithm>
#include <filesystem>
#include <iostream>
#include <sstream>
#include <string>
#include <vector>

#pragma comment(lib, "CldApi.lib")
#pragma comment(lib, "Winhttp.lib")
#pragma comment(lib, "Shell32.lib")
#pragma comment(lib, "Ole32.lib")
using namespace std;
namespace fs = std::filesystem;

static INTERNET_PORT port;
static wstring auth;
struct Http {
    HINTERNET h;
    ~Http() { if (h) WinHttpCloseHandle(h); }
};

static wstring wide(const string& input) {
    int n = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, input.data(), (int)input.size(), nullptr, 0);
    wstring result(n, 0);
    if (n) MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, input.data(), (int)input.size(), result.data(), n);
    return result;
}
static HRESULT transfer(const CF_CALLBACK_INFO* info, LONGLONG offset, LONGLONG length, void* data) {
    CF_OPERATION_INFO op{};
    op.StructSize = sizeof(op);
    op.Type = CF_OPERATION_TYPE_TRANSFER_DATA;
    op.ConnectionKey = info->ConnectionKey;
    op.TransferKey = info->TransferKey;
    op.RequestKey = info->RequestKey;
    CF_OPERATION_PARAMETERS params{};
    params.ParamSize = FIELD_OFFSET(CF_OPERATION_PARAMETERS, TransferData) + sizeof(params.TransferData);
    params.TransferData.CompletionStatus = data ? 0 : (NTSTATUS)0xC0000001L;
    params.TransferData.Buffer = data;
    params.TransferData.Offset.QuadPart = offset;
    params.TransferData.Length.QuadPart = length;
    return CfExecute(&op, &params);
}
static void CALLBACK hydrate(const CF_CALLBACK_INFO* info, const CF_CALLBACK_PARAMETERS* request) {
    auto pos = request->FetchData.RequiredFileOffset.QuadPart;
    auto left = request->FetchData.RequiredLength.QuadPart;
    try {
        string identity((const char*)info->FileIdentity, info->FileIdentityLength);
        auto split = identity.find('\t');
        if (split == string::npos || identity.find_first_of("\r\n") != string::npos) throw 1;
        wstring path = L"/storage/file/" + wide(identity.substr(split+1));
        Http session{WinHttpOpen(L"LinxiqStorage", WINHTTP_ACCESS_TYPE_NO_PROXY, nullptr, nullptr, 0)};
        Http link{WinHttpConnect(session.h, L"127.0.0.1", port, 0)};
        Http get{WinHttpOpenRequest(link.h, L"GET", path.c_str(), nullptr, nullptr, nullptr, WINHTTP_FLAG_ESCAPE_DISABLE)};
        DWORD noRedirect = WINHTTP_DISABLE_REDIRECTS;
        wstring headers = auth + L"\r\nIf-Match: " + wide(identity.substr(0, split)) +
            L"\r\nRange: bytes=" + to_wstring(pos) + L"-" + to_wstring(pos + left - 1);
        if (!get.h || !WinHttpSetOption(get.h, WINHTTP_OPTION_DISABLE_FEATURE, &noRedirect, sizeof(noRedirect)) ||
            !WinHttpSendRequest(get.h, headers.c_str(), -1, nullptr, 0, 0, 0) || !WinHttpReceiveResponse(get.h, nullptr)) throw 1;
        DWORD status = 0, len = sizeof(status);
        if (!WinHttpQueryHeaders(get.h, WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER, nullptr, &status, &len, nullptr) || status != 206) throw 1;
        vector<char> buffer(256*1024);
        while (left > 0) {
            DWORD want = (DWORD)min<LONGLONG>(left, buffer.size()), have = 0;
            while (have < want) {
                DWORD n = 0;
                if (!WinHttpReadData(get.h, buffer.data()+have, want-have, &n) || !n) throw 1;
                have += n;
            }
            if (FAILED(transfer(info, pos, have, buffer.data()))) return;
            left -= have;
            pos += have;
        }
    } catch (...) { transfer(info, pos, left, nullptr); }
}

static bool directory(const fs::path& path, bool create = true) {
    if (create && !CreateDirectoryW(path.c_str(), nullptr) && GetLastError() != ERROR_ALREADY_EXISTS) return false;
    auto flags = GetFileAttributesW(path.c_str());
    return flags != INVALID_FILE_ATTRIBUTES && (flags & FILE_ATTRIBUTE_DIRECTORY) && !(flags & FILE_ATTRIBUTE_REPARSE_POINT);
}
static void pruneEmptyAncestors(const fs::path& root, fs::path dir) {
    while (dir != root && dir.has_parent_path()) {
        if (!RemoveDirectoryW(dir.c_str())) break;
        dir = dir.parent_path();
    }
}
static void pruneEmptySubdirs(const fs::path& dir, const fs::path& root) {
    error_code ec;
    for (const auto& entry : fs::directory_iterator(dir, fs::directory_options::skip_permission_denied, ec)) {
        if (ec) break;
        auto flags = GetFileAttributesW(entry.path().c_str());
        if (flags == INVALID_FILE_ATTRIBUTES || !(flags & FILE_ATTRIBUTE_DIRECTORY) || (flags & FILE_ATTRIBUTE_REPARSE_POINT)) continue;
        pruneEmptySubdirs(entry.path(), root);
        if (entry.path() != root) RemoveDirectoryW(entry.path().c_str());
    }
}
static bool setPlaceholderReadOnly(const fs::path& path, bool readonly, bool* wasReadOnly = nullptr) {
    HANDLE handle = CreateFileW(path.c_str(), FILE_READ_ATTRIBUTES | FILE_WRITE_ATTRIBUTES,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr, OPEN_EXISTING,
        FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
    if (handle == INVALID_HANDLE_VALUE) return false;
    bool ok = false;
    FILE_BASIC_INFO basic{};
    alignas(CF_PLACEHOLDER_BASIC_INFO) BYTE data[8192]{};
    if (GetFileInformationByHandleEx(handle, FileBasicInfo, &basic, sizeof(basic)) &&
        !(basic.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) &&
        SUCCEEDED(CfGetPlaceholderInfo(handle, CF_PLACEHOLDER_INFO_BASIC, data, sizeof(data), nullptr))) {
        auto info = reinterpret_cast<CF_PLACEHOLDER_BASIC_INFO*>(data);
        bool had = (basic.FileAttributes & FILE_ATTRIBUTE_READONLY) != 0;
        if (wasReadOnly) *wasReadOnly = had;
        if (had == readonly) {
            ok = true;
        } else if (readonly || info->InSyncState == CF_IN_SYNC_STATE_IN_SYNC) {
            FILE_BASIC_INFO next{};
            DWORD attrs = readonly ? (basic.FileAttributes | FILE_ATTRIBUTE_READONLY)
                                   : (basic.FileAttributes & ~FILE_ATTRIBUTE_READONLY);
            next.FileAttributes = attrs ? attrs : FILE_ATTRIBUTE_NORMAL;
            ok = SetFileInformationByHandle(handle, FileBasicInfo, &next, sizeof(next)) != 0;
        }
    }
    CloseHandle(handle);
    return ok;
}
static void change(const fs::path& root, const vector<string>& parts) {
    if (parts.size() < 2) return;
    const auto& action = parts[0];
    bool isFile = action == "file" && parts.size() == 6;
    if (!isFile && action != "remove" && action != "evict") return;
    fs::path relative(wide(parts[1]));
    if (relative.has_root_path() || relative.empty()) return;
    fs::path parent = root;
    for (auto& part : relative.parent_path()) {
        if (part == ".." || part == "." || !directory(parent / part, isFile)) return;
        parent /= part;
    }
    auto path = root / relative;
    auto name = relative.filename();
    if (name == "." || name == ".." || name.empty()) return;
    CF_FS_METADATA meta{};
    string identity;
    if (isFile) {
        meta.BasicInfo.FileAttributes = FILE_ATTRIBUTE_READONLY;
        meta.BasicInfo.LastWriteTime.QuadPart = stoll(parts[4])*10000 + 116444736000000000LL;
        meta.BasicInfo.CreationTime = meta.BasicInfo.LastAccessTime = meta.BasicInfo.ChangeTime = meta.BasicInfo.LastWriteTime;
        meta.FileSize.QuadPart = stoll(parts[3]);
        identity = parts[2] + "\t" + parts[5];
        if (GetFileAttributesW(path.c_str()) == INVALID_FILE_ATTRIBUTES) {
            CF_PLACEHOLDER_CREATE_INFO create{};
            create.RelativeFileName = name.c_str();
            create.FsMetadata = meta;
            create.FileIdentity = identity.data();
            create.FileIdentityLength = (DWORD)identity.size();
            create.Flags = CF_PLACEHOLDER_CREATE_FLAG_MARK_IN_SYNC;
            CfCreatePlaceholders(parent.c_str(), &create, 1, CF_CREATE_FLAG_NONE, nullptr);
            return;
        }
    }
    // Remove only needs DELETE access; requesting WRITE_ACCESS fails with E_ACCESSDENIED on read-only placeholders.
    if (action == "remove") {
        HANDLE file = INVALID_HANDLE_VALUE;
        if (FAILED(CfOpenFileWithOplock(path.c_str(), CF_OPEN_FILE_FLAG_EXCLUSIVE | CF_OPEN_FILE_FLAG_DELETE_ACCESS, &file))) return;
        bool deleted = false;
        alignas(CF_PLACEHOLDER_BASIC_INFO) BYTE data[8192]{};
        if (SUCCEEDED(CfGetPlaceholderInfo(file, CF_PLACEHOLDER_INFO_BASIC, data, sizeof(data), nullptr))) {
            auto old = reinterpret_cast<CF_PLACEHOLDER_BASIC_INFO*>(data);
            if (old->InSyncState == CF_IN_SYNC_STATE_IN_SYNC) {
                FILE_DISPOSITION_INFO_EX disposition{FILE_DISPOSITION_FLAG_DELETE | FILE_DISPOSITION_FLAG_IGNORE_READONLY_ATTRIBUTE};
                deleted = SetFileInformationByHandle(CfGetWin32HandleFromProtectedHandle(file), FileDispositionInfoEx, &disposition, sizeof(disposition)) != 0;
            }
        }
        CfCloseHandle(file);
        if (deleted) pruneEmptyAncestors(root, parent);
        return;
    }
    // Probe without WRITE_ACCESS first so unchanged or pinned read-only placeholders need no attribute change.
    bool needsWrite = false;
    {
        HANDLE probe = INVALID_HANDLE_VALUE;
        if (FAILED(CfOpenFileWithOplock(path.c_str(), CF_OPEN_FILE_FLAG_EXCLUSIVE, &probe))) return;
        alignas(CF_PLACEHOLDER_BASIC_INFO) BYTE data[8192]{};
        if (SUCCEEDED(CfGetPlaceholderInfo(probe, CF_PLACEHOLDER_INFO_BASIC, data, sizeof(data), nullptr))) {
            auto old = reinterpret_cast<CF_PLACEHOLDER_BASIC_INFO*>(data);
            if (old->InSyncState == CF_IN_SYNC_STATE_IN_SYNC) {
                if (action == "evict" && old->PinState != CF_PIN_STATE_PINNED) needsWrite = true;
                else if (!identity.empty() && identity != string((const char*)old->FileIdentity, old->FileIdentityLength)) needsWrite = true;
            }
        }
        CfCloseHandle(probe);
    }
    if (!needsWrite) return;
    // CfUpdatePlaceholder and CfDehydratePlaceholder require WRITE_ACCESS, which NTFS denies while READONLY is set.
    bool wasReadOnly = false;
    if (!setPlaceholderReadOnly(path, false, &wasReadOnly)) return;
    struct RestoreReadOnly {
        const fs::path& path;
        bool active;
        ~RestoreReadOnly() { if (active) setPlaceholderReadOnly(path, true); }
    } restore{path, wasReadOnly};
    struct ProtectedHandle {
        HANDLE h = INVALID_HANDLE_VALUE;
        ~ProtectedHandle() { if (h != INVALID_HANDLE_VALUE) CfCloseHandle(h); }
    } file;
    if (FAILED(CfOpenFileWithOplock(path.c_str(), CF_OPEN_FILE_FLAG_EXCLUSIVE | CF_OPEN_FILE_FLAG_WRITE_ACCESS, &file.h))) return;
    alignas(CF_PLACEHOLDER_BASIC_INFO) BYTE data[8192]{};
    if (SUCCEEDED(CfGetPlaceholderInfo(file.h, CF_PLACEHOLDER_INFO_BASIC, data, sizeof(data), nullptr))) {
        auto old = reinterpret_cast<CF_PLACEHOLDER_BASIC_INFO*>(data);
        if (old->InSyncState == CF_IN_SYNC_STATE_IN_SYNC) {
            if (action == "evict" && old->PinState != CF_PIN_STATE_PINNED) {
                LARGE_INTEGER start{}, all{}; all.QuadPart = -1;
                CfDehydratePlaceholder(file.h, start, all, CF_DEHYDRATE_FLAG_NONE, nullptr);
            } else if (!identity.empty() && identity != string((const char*)old->FileIdentity, old->FileIdentityLength)) {
                CfUpdatePlaceholder(file.h, &meta, identity.data(), (DWORD)identity.size(), nullptr, 0,
                    CF_UPDATE_FLAG_DEHYDRATE | CF_UPDATE_FLAG_MARK_IN_SYNC | CF_UPDATE_FLAG_VERIFY_IN_SYNC, nullptr, nullptr);
            }
        }
    }
}
int wmain(int argc, wchar_t** argv) {
    if (argc != 2 || wcslen(argv[1]) != 64 || wcsspn(argv[1], L"0123456789abcdef") != 64) return 2;
    string text;
    if (!getline(cin, text) || text.find('\t') == string::npos) return 2;
    port = (INTERNET_PORT)stoi(text);
    auth = L"Authorization: Bearer " + wide(text.substr(text.find('\t')+1));
    PWSTR profile = nullptr;
    if (FAILED(SHGetKnownFolderPath(FOLDERID_Profile, 0, nullptr, &profile))) return 3;
    fs::path root = fs::path(profile) / (wstring(L"LinxiqStorage-") + wstring(argv[1], 12));
    CoTaskMemFree(profile);
    if (!directory(root)) return 4;
    CF_SYNC_REGISTRATION reg{};
    reg.StructSize = sizeof(reg);
    reg.ProviderName = L"灵栖共享存储";
    reg.ProviderVersion = L"1.0";
    reg.SyncRootIdentity = argv[1];
    reg.SyncRootIdentityLength = 64*sizeof(wchar_t);
    CF_SYNC_POLICIES policy{};
    policy.StructSize = sizeof(policy);
    policy.Hydration.Primary = CF_HYDRATION_POLICY_PROGRESSIVE;
    policy.Population.Primary = CF_POPULATION_POLICY_ALWAYS_FULL;
    policy.InSync = CF_INSYNC_POLICY_TRACK_FILE_LAST_WRITE_TIME;
    if (FAILED(CfRegisterSyncRoot(root.c_str(), &reg, &policy, CF_REGISTER_FLAG_UPDATE))) return 5;
    CF_CALLBACK_REGISTRATION callbacks[] = {{CF_CALLBACK_TYPE_FETCH_DATA, hydrate}, CF_CALLBACK_REGISTRATION_END};
    CF_CONNECTION_KEY connection{};
    if (FAILED(CfConnectSyncRoot(root.c_str(), callbacks, nullptr, CF_CONNECT_FLAG_NONE, &connection))) return 6;
    pruneEmptySubdirs(root, root);
    while (getline(cin, text)) {
        stringstream stream(text);
        vector<string> parts;
        for (string part; getline(stream, part, '\t');) parts.push_back(part);
        try { change(root, parts); } catch (...) { /* leave the last verified version intact */ }
    }
    CfDisconnectSyncRoot(connection);
    return 0;
}
