/**
 * Source snippet embedded verbatim into generated fake-Pi executables in
 * integration tests.
 *
 * The real Pi turn-boundary extension emits the per-spawn submit-ready proof
 * (OSC 7501 with `kind=botmux-submit-ready` and the worker-minted nonce) on
 * native `session_start`. The worker arms its Pi submit-ready gate only for a
 * fresh `pi` spawn on a raw-byte backend and injects
 * `BOTMUX_PI_SUBMIT_READY_NONCE`; every other launch (adopt, warm reattach,
 * non-raw backend, oh-my-pi/other CLI) has no nonce in the child env, so this
 * snippet is a no-op there. Embedding it in every fake Pi keeps fixtures on
 * the same protocol as the real extension instead of leaving the gate held.
 *
 * The value is inserted into a test's fake-script template literal and written
 * to disk, so the `\\x1b` / `\\x07` escapes below must remain the literal
 * backslash-escape text the generated fake Pi parses as ESC / BEL.
 */
export const FAKE_PI_SUBMIT_READY_EMIT =
  "const __bmSubmitReadyNonce = process.env.BOTMUX_PI_SUBMIT_READY_NONCE; "
  + "if (__bmSubmitReadyNonce) process.stdout.write('\\x1b]7501;state=idle:kind=botmux-submit-ready:id=' + __bmSubmitReadyNonce + '\\x07');";
