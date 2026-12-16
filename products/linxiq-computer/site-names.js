/** What people call a website: 淘宝 rather than buy.taobao.com; a site not in the list goes by its address. */
const SITES = [
  ['taobao.com', '淘宝'], ['tmall.com', '天猫'], ['1688.com', '1688'], ['goofish.com', '闲鱼'], ['alipay.com', '支付宝'], ['jd.com', '京东'],
  ['pinduoduo.com', '拼多多'], ['yangkeduo.com', '拼多多'], ['tenpay.com', '微信支付'], ['pay.weixin.qq.com', '微信支付'], ['weixin.qq.com', '微信'], ['wechat.com', '微信'],
  ['meituan.com', '美团'], ['dianping.com', '大众点评'], ['ele.me', '饿了么'], ['douyin.com', '抖音'], ['xiaohongshu.com', '小红书'], ['kuaishou.com', '快手'], ['bilibili.com', 'B 站'],
  ['weibo.com', '微博'], ['zhihu.com', '知乎'], ['12306.cn', '12306'], ['ctrip.com', '携程'], ['fliggy.com', '飞猪'], ['qunar.com', '去哪儿'], ['didiglobal.com', '滴滴'],
  ['aliyun.com', '阿里云'], ['cloud.tencent.com', '腾讯云'], ['huaweicloud.com', '华为云'], ['volcengine.com', '火山引擎'], ['unionpay.com', '银联'], ['95516.com', '云闪付'],
  ['amazon.com', '亚马逊'], ['amazon.cn', '亚马逊'], ['amazon.co.jp', '亚马逊日本'], ['ebay.com', 'eBay'], ['paypal.com', 'PayPal'], ['stripe.com', 'Stripe'],
  ['apple.com', 'Apple'], ['google.com', 'Google'], ['microsoft.com', '微软'], ['steampowered.com', 'Steam'], ['github.com', 'GitHub'], ['openai.com', 'OpenAI'], ['chatgpt.com', 'ChatGPT'],
  ['claude.ai', 'Claude'], ['anthropic.com', 'Anthropic'], ['cloudflare.com', 'Cloudflare'], ['x.com', 'X'], ['youtube.com', 'YouTube'], ['netflix.com', 'Netflix'],
]

/** The site of a page's address in words, with its real address: nobody takes one for another by its name alone. */
export function siteCalled(url) {
  let host = ''
  try { host = new URL(url).hostname.toLowerCase().replace(/\.$/, '') } catch { /* said as it is */ }
  const name = SITES.find(([site]) => host === site || host.endsWith(`.${site}`))?.[1]
  return { host, name: name ?? host.replace(/^www\./, '') }
}

/** Who does what, as one sentence: 小木（Mac 上的 Claude Code）要在淘宝付款, Mac 上的 Claude Code 要在淘宝付款; a title of a request, at most 120. */
export const asks = (who, what) => `${who}${/[\u3000-\u9fff\uff00-\uffef]$/.test(who) ? '' : ' '}${what}`.slice(0, 120)
