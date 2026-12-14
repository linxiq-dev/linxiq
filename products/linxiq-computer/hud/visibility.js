/**
 * What the pages (page.jsx, board.jsx) stop while nobody sees them: #hud.paused while the page is hidden (minimised,
 * occluded, another tab: the WebView says so), and .offscreen on a task card scrolled out of sight. motion.css pauses
 * their animations; `whenSeen()` lets a page's timers wait for it to be seen again.
 */
export function watchVisibility(root) {
  const sync = () => root.classList.toggle('paused', document.hidden)
  document.addEventListener('visibilitychange', sync)
  sync()
  if (typeof IntersectionObserver !== 'function' || typeof MutationObserver !== 'function') return
  const seen = new IntersectionObserver(entries => { for (const entry of entries) entry.target.classList.toggle('offscreen', !entry.isIntersecting) })
  const watched = new WeakSet()
  const attach = () => { for (const card of root.querySelectorAll('.tree-card')) if (!watched.has(card)) { watched.add(card); seen.observe(card) } }
  new MutationObserver(attach).observe(root, { childList: true, subtree: true })
  attach()
}

/** Resolves at once while the page is seen, else when it is seen again. */
export function whenSeen() {
  if (!document.hidden) return Promise.resolve()
  return new Promise(resolve => {
    const seen = () => { if (document.hidden) return; document.removeEventListener('visibilitychange', seen); resolve() }
    document.addEventListener('visibilitychange', seen)
  })
}
