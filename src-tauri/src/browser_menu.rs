//! Right-click inside frames the page cannot reach (an extension's panel, a preview from another port): the web view's own
//! menu (Back, Refresh, Save as, Print) opens only where text is typed. The page itself has the same rule from
//! browser-menu.ts. Added through `initialization_script_for_all_frames`, so nothing is written into the framed page's files.

pub const FRAMES: &str = r#"if (window !== window.top && !/Android/.test(navigator.userAgent)) window.addEventListener('contextmenu', (event) => {
  const at = event.composedPath()[0];
  const typed = at && at.nodeType === 1 && (at.isContentEditable || at.closest('textarea, input:not([type="button"], [type="checkbox"], [type="color"], [type="file"], [type="image"], [type="radio"], [type="range"], [type="reset"], [type="submit"]), .xterm'));
  if (!typed) event.preventDefault();
});"#;
