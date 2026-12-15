# Live video: Vidu S3 (replaces Morphly)

Live camera editing now talks to **Vidu S3 real-time editing** directly
(`https://platform.vidu.com/vidu-stream/doc`, S3 Editing → Real-time Edition).

## How a session runs

1. **Start** opens the app session (`/api/start-session`), same wallet/plan rules as before.
2. If a reference image is chosen, the browser sends it to `/api/vidu?op=image`; the server uploads it to Vidu
   (create → PUT → finish) and gets an `ssupload:?id=…` URI.
3. `/api/vidu?op=create` (server) calls `POST https://api.vidu.com/live/v1/streams` with
   `model: "vidu-s3"` (always explicit — an empty model silently falls back to S2), the prompt, the image URIs,
   `enhance: true`, the chosen resolution (720p/1080p) and `moderation: "strict"`.
   The live id is saved on the app session (`metadata.vidu_live_id`) and `realtime_credential_issued_at` is set,
   so the existing billing heartbeat logic is unchanged.
4. The browser opens the control WebSocket
   `wss://api.vidu.com/live/s_editing/realtime/{live_id}/stream?conn_id=N&client_secret=…`,
   sends `conn_init` (type 1) and waits for `conn_init_ack` (type 2, `success: true`).
5. The browser joins the Alibaba Cloud RTC room (`aliyun-rtc-sdk`, Vidu's default managed provider),
   publishes the selected camera, and shows **only** the `render_uid` stream (the edited video) in the output
   element. The virtual camera / OBS preview read from that element as before.
6. Uploading a new image mid-session sends a type 19 update (full replacement: prompt + images) and waits for the
   matching type 104 result.
7. **Stop** sends hangup (type 5), leaves the RTC room, closes the WebSocket, then closes the app session.
   Vidu's billed seconds / cost for the live are fetched afterwards (`/api/vidu?op=status`) and written to the
   desktop log.

Reconnects: an unexpected WebSocket close reconnects with a larger `conn_id` inside Vidu's 15-second grace period.
Close code 4001 (replaced) never reconnects. A type 6 hangup (e.g. `audit_violation`) stops the session.

## Server settings (Vercel → Project → Environment Variables)

| Variable | Value |
| --- | --- |
| `VIDU_API_KEY` | API key from platform.vidu.com. Server only — never a `VITE_` variable. |
| `APP_ORIGIN` | Exact website origin, e.g. `https://format-boy-cam.vercel.app` |
| `APP_DESKTOP_ORIGIN` | `http://localhost:5173` (packaged desktop app) |
| `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` | unchanged |

`MORPHLY_API_KEY` is no longer used and can be deleted.

Routing: `/api/vidu` is rewritten to `/api/start-session?action=vidu` (keeps the Vercel function count unchanged).

## Things to confirm on the first real session

These are not stated precisely in Vidu's public docs, so the code makes a reasonable choice and the first live
test should confirm it:

- **Auth header format.** Live calls send `Authorization: vda_<key>` (if the stored key already starts with
  `vda_`, it is sent as-is). Uploads send `Authorization: Token <key>`. A 401 shows `VIDU_API_KEY_REJECTED`.
- **Upload endpoint.** `POST https://api.vidu.com/tools/v2/files/uploads` → PUT `put_url` → `PUT …/{id}/finish`.
  If image uploads fail with `VIDU_UPLOAD_FAILED`, check this path against the Vidu dashboard docs.
- **RTC provider.** Only `artc` (the default) is implemented in the app. If Vidu returns another provider the app
  shows `RTC_PROVIDER_UNSUPPORTED`.
- **Concurrency.** Vidu's error docs mention a per-account limit on simultaneous lives (HTTP 429 →
  "Live video is busy"). Ask Vidu what limit your account has before opening to many users.

## Tests

`npm run test:vidu` — server route (auth, origin, validation, upstream mapping, upload flow, ownership of status)
and the WebSocket protocol (handshake, updates, server hangup, reconnect, 4001, hangup order).
