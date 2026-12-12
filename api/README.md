# crowforge-api

Game backend for CROWFORGE games on Cloud Run + Firestore. Separate Cloud Run service, so the website is not affected.

- Reads the legacy Google Sheet (`TavernLegendsRuntime`) once per hour and mirrors tickets and the
  Beer Tapped leaderboard into Firestore. The sheet is never written. Old game builds keep using Apps Script.
- New game versions write directly to this API.

## Endpoints

| Method | Path | Auth | Body / query | Response |
| --- | --- | --- | --- | --- |
| GET | `/v1/games/{gameId}/leaderboards/{boardId}` | none | `?limit=10&name=<player>&steamId=<id>` | `{entries:[{rank,name,score,version,updatedAt,verified}], me:{rank,name,score}\|null}` |
| POST | `/v1/games/{gameId}/counters/{counterId}/add` | `X-Game-Key` + `Authorization: Bearer <token>` (required) | `{amount, slotId?, version?}` | `{accepted, flagged, total, periods:{day,week,month}}` (accepted is capped by `maxPerMinute` since the last add; the rest is recorded in `counterFlags`) |
| POST | `/v1/games/{gameId}/counters/{counterId}/set` | `X-Game-Key` + `Authorization: Bearer <token>` (required) | `{value, slotId?, version?}` | `{value, previous}` (plain value per player, may go down, no periods, no plausibility cap) |
| GET | `/v1/games/{gameId}/counters/{counterId}/value` | none | `?steamId=` | `{counterId, value, rank, exists}` (value 0, rank null if not set yet) |
| GET | `/v1/games/{gameId}/counters/{counterId}/leaderboard` | none | `?period=all\|day\|week\|month&offset=0\|-1&limit=10&steamId=` | `{counterId, period, key, startsAt, endsAt, entries:[{rank,name,value}], me}` (periods in Vienna time, week Monday to Monday). Unknown counter ids (`[a-z0-9-]`, max 40 chars) are created on first use. |
| POST | `/v1/games/{gameId}/auth/steam` | `X-Game-Key` | `{ticket, name?}` (hex from `GetAuthTicketForWebApi("crowforge-api")`) | `{token, expiresIn, steamId, name}` (token valid 1 h) |
| POST | `/v1/games/{gameId}/leaderboards/{boardId}/scores` | `X-Game-Key`, optional `Authorization: Bearer <token>` | `{name, score, version}` | `{best, improved, rank}` (with token: stored under the SteamID, Steam name wins) |
| POST | `/v1/games/{gameId}/tickets` | `X-Game-Key` | `{reporter, title, description, build, totalDays, taverns:[{type,name,level,workers}]}` | `{id, duplicate}` |
| GET | `/v1/games/{gameId}/commands?player=` | `X-Game-Key` | – | `{commands:[{id,action,param,createdAt}], serverTime}` (active commands for that player that are not done yet) |
| POST | `/v1/games/{gameId}/commands/{commandId}/done` | `X-Game-Key` | `{player}` | `{id, done, already}` (game ran the command; it is no longer handed out. Idempotent, 403 if player is not the target, 404 if unknown) |
| POST | `/internal/sync` | Google ID token (allow-listed e-mail) | – | sync report |
| GET | `/healthz` | none | – | `{ok:true}` |

Current ids: `gameId = tavern-legends` (board `beer-tapped`), `werewolf-hunter` (tickets only).

**Keys:** one `X-Game-Key` per game (`keyEnv` in `src/config.js`): Tavern Legends `GAME_KEY`, Werewolf Hunter `GAME_KEY_WEREWOLF_HUNTER`. A key only writes to its own game. Tickets also accept `map`, `sessionId` and `recentEvents` (max 50 lines) for games without taverns.

**Limits:** score must be an integer `0..maxScore`, may rise by at most `maxIncreasePerSubmit` per submit,
max 2 submits per player per minute. Bug reports: 5 per IP per 10 minutes, identical reports stored once.

**Steam sign-in:** needs `STEAM_WEB_API_KEY` (publisher key, secret `steam-web-api-key`) and the game's `steamAppId`
(`TL_STEAM_APP_ID`). Without the key the auth route answers 503. Games with `scoreRequiresSteam` (Tavern Legends) refuse score submits without a Steam token (401); old builds keep writing to the sheet, which the sync imports.
Tokens are HMAC-signed with a key derived from the Steam key, so rotating the Steam key logs everyone out.

**Security caveat:** `X-Game-Key` ships inside the game build and can be extracted. Unsigned score submits stay
possible for old builds; only entries with `verified: true` are tied to a real Steam account.

## Firestore layout

```
games/{gameId}/leaderboards/{boardId}/entries/{playerKey}   name, score, version, verified, source, updatedAt
games/{gameId}/tickets/{ticketId}                            sheet_* (from sheet) or api_* (from game)
games/{gameId}/counters/{counterId}/periods/{all|dYYYY-MM-DD|wYYYY-WW|mYYYY-MM}/entries/steam:{id}   value, name, slots{slotId: n}
games/{gameId}/counterFlags/{auto}                           adds above the plausibility limit
games/{gameId}/hiddenPlayers/{playerKey}                     written by the dashboard: entry id (steam:{id} or name:{name}) left out of every leaderboard and counter top list and of other players' ranks
games/{gameId}/commands/{commandId}                          written by the dashboard: target (lowercase player name), action, param, createdAt, expiresAt; status "done", doneAt, donePlayer set by the game
games/{gameId}/sync/{name}                                   row hashes of the last sheet sync
```

`playerKey = name:<lower-case name>` until Steam IDs are verified.

## Deploy (Cloud Shell)

One-time: newer projects build `--source` deploys with the Compute default service account, which needs build rights:

```
PROJECT_NUMBER=$(gcloud projects describe crowforge-platform --format='value(projectNumber)')
gcloud projects add-iam-policy-binding crowforge-platform \
  --member="serviceAccount:${PROJECT_NUMBER}-compute@developer.gserviceaccount.com" \
  --role=roles/cloudbuild.builds.builder --condition=None
```

```
gcloud run deploy crowforge-api --source . --region europe-west3 \
  --service-account crowforge-api@crowforge-platform.iam.gserviceaccount.com \
  --allow-unauthenticated --max-instances 2 --memory 256Mi \
  --set-secrets GAME_KEY=crowforge-game-key:latest,GAME_KEY_WEREWOLF_HUNTER=crowforge-game-key-werewolf-hunter:latest \
  --set-env-vars "^;^SYNC_ALLOWED_EMAILS=crowforge-api@crowforge-platform.iam.gserviceaccount.com,$(gcloud config get-value account)"
```

If the org policy *Domain restricted sharing* blocks `allUsers` ("Setting IAM policy failed"), make the
service public without touching the org policy:

```
gcloud run services update crowforge-api --region europe-west3 --no-invoker-iam-check
```

The sheet must be shared (Viewer) with `crowforge-api@crowforge-platform.iam.gserviceaccount.com`.

## Tests

```
npm install && npm test
```

## Sheet sync schedule

Cloud Shell user tokens have a different audience, so trigger the sync through Cloud Scheduler (uses the service account's OIDC token):

```
URL=$(gcloud run services describe crowforge-api --region europe-west3 --format='value(status.url)')
gcloud scheduler jobs create http crowforge-sheet-sync --location europe-west3 --schedule "0 * * * *" \
  --time-zone "Europe/Vienna" --uri "$URL/internal/sync" --http-method POST \
  --oidc-service-account-email crowforge-api@crowforge-platform.iam.gserviceaccount.com --oidc-token-audience "$URL"
gcloud scheduler jobs run crowforge-sheet-sync --location europe-west3   # run now
gcloud run services logs read crowforge-api --region europe-west3 --limit 5
```
