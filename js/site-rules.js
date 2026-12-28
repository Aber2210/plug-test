// 站点规则 + 反爬/验证页识别（U-14，2026-11-28）
// 用途：
//   1) 站点规则：已知中文站点的正文容器选择器（按顺序尝试，命中即用）；
//   2) 验证页识别：抓到"安全验证/Cloudflare/人机校验"这类页面时，明确报错而不是把验证文本当正文总结。
// 注意：规则表只影响"取哪个容器"，不改动其它抓取逻辑；未命中时仍走通用打分（reader-engine.pickRegion）。

export const SITE_RULES = [
  // 财新（用户实测样张：正文在 #Main_Content_Val，页面侧栏噪声多）
  { host: /(^|\.)caixin\.com$/i, sel: '#Main_Content_Val, .text' },
  // 微信公众号
  { host: /^mp\.weixin\.qq\.com$/i, sel: '#js_content' },
  // 中文门户
  { host: /(^|\.)sina\.com\.cn$/i, sel: '#artibody, #article, .article' },
  { host: /(^|\.)163\.com$/i, sel: '.post_body, #endText' },
  { host: /(^|\.)qq\.com$/i, sel: '#Cnt-Main-Article-QQ, .content' },
  { host: /(^|\.)sohu\.com$/i, sel: '#mp-editor, .article' },
  { host: /(^|\.)ifeng\.com$/i, sel: '#main_content, .main_content' },
  { host: /(^|\.)thepaper\.cn$/i, sel: '.news_txt, #ivs_content' },
  { host: /(^|\.)36kr\.com$/i, sel: '.articleDetailContent, .article-content' },
  { host: /(^|\.)jiemian\.com$/i, sel: '.article-content, #article-content' },
  { host: /(^|\.)huxiu\.com$/i, sel: '.article__content, #article_content' },
  { host: /(^|\.)zhihu\.com$/i, sel: '.Post-RichText, .RichText' },
];

/** 按 host 命中规则，返回选择器字符串；未命中返回 '' */
export function siteSelectorFor(url) {
  try {
    const host = new URL(url).hostname;
    const hit = SITE_RULES.find((r) => r.host.test(host));
    return hit ? hit.sel : '';
  } catch {
    return '';
  }
}

/** 验证/反爬页特征：命中即视为抓取失败，而不是"正文就是这些字" */

/** 跨语言通用正文容器（语言无关的 class 约定，覆盖 WordPress/Ghost/Medium/Substack 等常见主题） */
export const GENERIC_SELECTORS = [
  '.post-content', '.entry-content', '.article-content', '.article-body', '.article__body',
  '.story-body', '.post-body', '.markdown-body', '.rich-text', '.prose', '.content-body',
  '[itemprop="articleBody"]',
].join(', ');
export const CHALLENGE_RE = /安全验证|访问行为触发了安全机制|请完成下方的安全验证|人机验证|滑动验证|验证码|Just a moment|Checking your browser|Verify you are human|Attention Required|Access denied|cf-browser-verification/i;
