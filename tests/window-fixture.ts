/**
 * The test window: the key every test app is given (src/server/window-key.ts) and the value a test sends when it wants
 * a request that is not the window's. tests/setup-window.ts gives every app, request and page the key by default.
 */
export const TEST_WINDOW = 'w'.repeat(43)
/** Sent as x-formrec-window to ask for no window key at all: the setup drops the header instead of adding the key. */
export const NO_WINDOW = 'none'
export const WINDOW_HEADER_NAME = 'x-formrec-window'
