"""Summarize view-timing lines by device, link reuse and negotiation generation (nearest rank)."""
import argparse
import json
import math
from collections import defaultdict
from pathlib import Path

STAGES = ("resolved", "link", "screenOpen", "iceAndFeatures", "offer", "answer", "videoIce",
          "firstVideoRtp", "receivedKeyUnit", "decoded", "windowFrame", "presented", "inputStart", "inputGathered", "inputAnswer", "inputOpen", "holder", "inputReady")
LINK = ("listed", "authorized", "presence", "rtcFactory", "transportStart", "signalingSocket", "helloAck", "peerAccepted", "controlOffer", "controlAnswer", "localIce", "remoteIce", "selectedPath", "secureReady", "discovered")
HOST = ("spawnToEntryMs", "gstInit", "encoderSelectionMs", "capturePlaying", "firstCapturedAtEncoder", "firstKeyUnit")


def stats(rows, key):
    values = sorted(row[key] for row in rows if isinstance(row.get(key), (int, float)))
    if not values:
        return {"n": 0, "p50": None, "p95": None}
    return {"n": len(values), "p50": values[math.ceil(len(values) * .50) - 1],
            "p95": values[math.ceil(len(values) * .95) - 1]}


def summarize(lines):
    sessions = {}
    for line in lines:
        if "view-timing " not in line:
            continue
        try:
            event = json.loads(line.split("view-timing ", 1)[1])
            key = event["session"], event["generation"]
            row = sessions.setdefault(key, {"device": event["device"], "generation": key[1], "stages": {}, "host": {}, "connection": {}})
            row["stages"][event["stage"]] = event["generationMs"] if key[1] else event["elapsedMs"]
            if event["stage"] == "link":
                row["route"] = event.get("mode")
                row["cohort"] = "retried" if event.get("attempt") else "warm" if event.get("cached") else "cold"
            row["host"].update(event.get("host") or {})
            row["connection"].update(event.get("connection") or {})
        except (ValueError, KeyError, TypeError):
            continue
    groups = defaultdict(list)
    for row in sessions.values():
        cohort = row.get("cohort", "renegotiated" if row["generation"] else "unclassified")
        groups[(row["device"], cohort)].append(row)
    return [{"device": device, "cohort": cohort, "attempts": len(rows),
             "withoutPresented": sum("presented" not in row["stages"] for row in rows),
             "stagesMs": {k: stats([r["stages"] for r in rows], k) for k in STAGES},
             "connectMs": {k: stats([r["connection"] for r in rows], k) for k in LINK},
             "hostMs": {k: stats([r["host"] for r in rows], k) for k in HOST}, "latest": rows[-1]}
            for (device, cohort), rows in groups.items()]


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("log", type=Path)
    args = parser.parse_args()
    with args.log.open(errors="replace") as log:
        print(json.dumps(summarize(log), ensure_ascii=False, indent=2))
