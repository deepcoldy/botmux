# DeepSeek Harness Web

BotMux's built-in `dsh-web` adapter submits prompts directly to the official DSH API Gateway. BotMux and the browser use the same DSH Web Host and session. This optional DSH plugin only implements browser navigation for **Take over terminal** and private Lark operation links. It targets DSH `0.3.0-rc.4`.

Pack and install the navigation plugin from the BotMux checkout:

```bash
archive=$(npm pack ./examples/dsh-web --silent)
dsh plugin --profile web add "$PWD/$archive"
dsh web --no-open
```

Copy the `token` value from the DSH launch URL into an owner-only file (mode `0600`) and refresh it after each DSH Host restart. The token authorizes an API peer on that Host. Keep it out of `bots.json`, command-line arguments, and browser-facing URLs. Set these in the BotMux daemon environment:

| Setting | Value |
| --- | --- |
| `BOTMUX_DSH_WEB_URL` | Browser-visible DSH Web root URL |
| `BOTMUX_DSH_WEB_API_URL` | Optional BotMux-to-DSH root URL. Defaults to `BOTMUX_DSH_WEB_URL`. Use HTTPS or loopback HTTP. |
| `BOTMUX_DSH_WEB_TOKEN_FILE` | Absolute path to the private launch token file |

Sign in to DSH Web, choose **DeepSeek Harness Web** in the Bot's Agent configuration and start a conversation. BotMux authenticates using DSH's `/connect` and follows session events over the official Gateway WebSocket. Forward WebSocket traffic if using a reverse proxy. The Host must have access to the configured working directory. Existing DSH sessions keep their native ID when upgraded from the socket-based bridge. On resume, a directory mismatch stops the runner so work cannot continue in an unintended workspace.

DSH supplies the model, tools, approvals, and isolation for execution. An explicit BotMux model is checked against the DSH selection. Set the model in DSH Web, or clear the BotMux setting to use DSH's selection. A queued BotMux input can be removed through the Gateway. Use DSH Web to stop a running turn. Its Gateway cancel operation addresses the session as a whole. BotMux reconnects, fills missed events through DSH history and retains the same prompt request ID.

If the DSH Host dies after claiming a queued prompt and before starting its step, the Gateway restores that input to the queue. DSH `0.3.0-rc.4` can leave the restored queue idle until a user sends another message in DSH Web. BotMux keeps observing the original request. A configured BotMux turn timeout removes that input if it is still queued.

DSH applies its own login and session permissions. A DSH owner can access the other sessions on that Host. Use separate Hosts where access must be separated.
