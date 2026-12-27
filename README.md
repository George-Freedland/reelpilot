# ReelPilot

Run a campaign once and it goes out to Instagram, TikTok, YouTube, X and LinkedIn, then every post is tracked. A campaign is usually a short video, and can also be a picture taken from the video or text only. ReelPilot runs on your own machine and posts through your own signed-in browser, so it needs no platform API keys.

Everything is a tree: **project → campaigns → posts**.

- **Projects** keep each brand's accounts, videos and campaigns apart (for example "SeedHub" and "Moonshine Valley"). You work in one project at a time, picked at the top of the page. Someone managing several brands or clients makes one project for each.
- **Accounts** belong to a project and each get their own Chrome profile, so every account of every project stays signed in at the same time. You sign in once in a real Chrome window; ReelPilot never sees or stores a password.
- **Campaigns** are one thing to say, sent to the accounts you pick. Each account gets one post, and each post can go out as the video, a picture or text only, depending on what the platform takes.
- **Posts** sit under their campaign with live status, a step log, and a screenshot whenever something stops.
- **Analytics** are read back from each post's own page every hour, every 12 hours or every 24 hours, or only when you press **Collect now**. Numbers are shown per campaign, with each post underneath.
- **An assistant on Home** makes videos for the current project from a description and can start campaigns on that project's accounts once you approve them. It runs on your own API key and is optional.
- **AI is optional and sparing.** Posting is scripted and costs no tokens. Outside the assistant, a model is only asked when a scripted step cannot be found, and the fix is remembered. You bring your own keys, as many as you like, and pick the model for each.
- **Multi-user.** Anyone using this install signs up with an email and password, and sees only their own projects.

It is local only for now: the server listens on `127.0.0.1` and nothing is hosted.

## Quick start

You need Node 20 or newer and Google Chrome. `ffmpeg` is needed for picture posts and for the assistant to make videos, and is otherwise optional (thumbnails, duration and frame size).

```bash
git clone <this repo> reelpilot
cd reelpilot
npm install
npm start
```

Open http://127.0.0.1:4747 and:

1. Create your user, then a project for each brand you post for.
2. **Accounts**: under the project, add an account per platform and press **Connect**. A Chrome window opens on that platform's sign-in page. Sign in as you normally would (two-factor codes included). The window closes by itself once you are in.
3. **Videos**: add videos, or import a folder or a single video file by its path (see [Captions](#captions)). Skip this step for text-only posts.
4. **Campaigns → New campaign**: pick a video or **Text only**, check the title, text and hashtags, then choose the accounts. Every connected account is ticked already, and each has its own format: Video, Picture or Text only. Tick **Dry run** the first time: it performs every step on the real site and stops before the final post button. Open the post to see a screenshot of the page at that point, which is what would have been posted. Then press **Post for real** on the campaign.
5. **Campaigns** shows every campaign with its posts and their progress. **Analytics** fills in after posts are published; set how often numbers are collected at the top of that page.

On YouTube a dry run leaves a private draft in YouTube Studio, because Studio saves the upload as soon as it starts; delete it there when you are done.

### Setting it up for someone else

Each person runs their own copy on their own computer, with their own sign-ins. Nothing in `data/` is shared or sent anywhere, so a copy of the code carries no accounts, videos or history. Give them access to the repository (or a zip of it without the `data/` and `node_modules/` folders) and the steps above. ReelPilot has to be running, on a computer that is awake, for scheduled campaigns and scheduled analytics to happen.

To try everything without touching a real account, add an account on the built-in **Sandbox** platform. It is a pretend social network served by ReelPilot itself.

## How posting works

Each platform has a small script in [`server/platforms/`](server/platforms) that walks the site's own screens: open the composer, attach the video or picture if there is one, fill in the text, wait for the upload, press post, read back the link. Every step has a plain-English goal and a list of selectors to try, handled by [`server/browser/flow.js`](server/browser/flow.js).

ReelPilot starts a normal Chrome for the account's profile folder (`data/profiles/<account id>`) and drives it over the DevTools protocol. Posting shows the window so you can watch or step in; analytics reads run without one, except on X, which does not load for a hidden browser.

| Platform | Video | Picture | Text only | Analytics read from the post |
| --- | --- | --- | --- | --- |
| Instagram | Reel | Photo post | no | views, likes, comments |
| TikTok | Video | no | no | views, likes, comments, shares, saves |
| YouTube | Video (vertical clips up to 3 min become Shorts) | no | no | views, likes, comments |
| X | Post with video | Post with picture | Post (280 characters) | views, likes, replies, reposts, bookmarks |
| LinkedIn | Feed post with video | Feed post with photo | Feed post | impressions, reactions, comments, reposts |
| Sandbox | Local test post | yes | yes | views, likes, comments, shares |

A **picture** is one frame of the campaign's video. You choose the moment (in seconds) when starting the campaign and see a preview. Instagram crops pictures taller than 4:5.

**Status of the platform scripts.** The engine, campaigns in all three formats, analytics and the dashboard are covered by an end-to-end test against the Sandbox in real Chrome. On the real sites:

| Platform | Checked so far |
| --- | --- |
| Instagram | Video published; picture checked by dry run |
| X | Video published; picture and text only checked by dry run |
| YouTube | Video published |
| TikTok | Runs to the end, but TikTok accepted the test post and never showed it on the account, so it ended as "Check needed". Treat TikTok as unproven. |
| LinkedIn | Written from how the site is built; not yet run on the real site in any format |

Sites change their pages often, so run a **dry run** per platform and format first. When a step cannot be found the post stops with a screenshot and the name of the step; fix the selector list in that platform's file, or turn on AI assist and let it find the element.

### What a post's status means

| Status | Meaning |
| --- | --- |
| Queued / Scheduled | Waiting for its turn or its time. ReelPilot must be running at a scheduled time. |
| Posting | A browser is working on it. |
| Published | The platform confirmed the post. If the link could not be read back, paste it in the post's details to get analytics. |
| Dry run OK | Every step worked and it stopped before the post button. Press **Post for real** to publish. |
| Check needed | The post button was clicked but the post is not showing on the account, so it may or may not be live. Look at the account, then mark it. ReelPilot never retries these on its own, to avoid posting twice. TikTok can accept a post and then hold it, for a review for example; the post's details then carry the link TikTok gave it. |
| Signed out | The account's sign-in expired. Connect it again and retry. |
| Failed | A step could not be completed before posting. Nothing was published. Retry is safe. |

## Captions

Each video has a title, a description and hashtags, and a campaign starts with its video's text. Change it in the campaign form to say something else for that campaign; a text-only campaign has only what you type. [`server/captions.js`](server/captions.js) turns those into what each platform expects (YouTube gets title plus description; Instagram, TikTok and LinkedIn get hook, description and hashtags; X is fitted into 280 characters with the link kept). You can override a video's text per platform in **Videos → Edit text**; the overrides apply while a campaign uses the video's own text.

**Import folder** adds every video in a folder without copying it, and picks up captions from:

- a Markdown sheet in the folder, with a heading naming each file and `**Title:**`, `**Description:**`, `**Hashtags:**` under it (the format of `marketing/shorts/shorts.md`), or
- `clip.json` (`{"title", "description", "hashtags"}`) or `clip.txt` (first line is the title) next to `clip.mp4`.

## API keys

**Settings → API keys** holds your Anthropic API keys. Save as many as you like, each with a name and its own model, for example a careful one on Opus and a cheap one on Haiku. One is marked **In use** and is the default everywhere; on Home you can pick another key and model for a single message. Keys are encrypted on disk with a key that stays on this machine and are never shown again.

If you save no key, ReelPilot uses credentials already on the machine (`ant auth login`, or `ANTHROPIC_API_KEY`; ant CLI: https://platform.claude.com/docs/en/cli-sdks-libraries/cli/quickstart).

**Settings → Token usage** shows calls, tokens and estimated cost by purpose. The default model is Claude Opus 5.6; Sonnet 5.6 and Haiku 5.5 cost less and are in the list. Opus 5.6 is not available to organizations on zero data retention.

## The assistant

**Home** is a chat with an assistant for the project picked at the top of the page. Each chat belongs to that one project: it reads only that project's videos, accounts, campaigns and analytics, saves what it makes into that project, and posts only to that project's accounts. Switch project to work on another brand.

What you can ask for:

- **Make a video.** Describe it ("a 20-second video on why founders should try SeedHub, three points and a call to action"). The assistant writes a storyboard of text scenes and ReelPilot renders it to an MP4 (vertical by default, also square and landscape), up to 2 minutes. It is saved in the project's video folder with its storyboard beside it as `.json`, and added to **Videos** with a title, description and hashtags.
- **Use your own pictures and music.** Files you put in the project's video folder can be used as scene images and as a soundtrack. Without music the video has a silent audio track, which platforms require.
- **Keep a look.** Ask it to remember colours, a font and a brand line; later videos in the project use them.
- **Start a campaign.** "Post it to every account", "post a picture from it on Instagram" or "post this on X as text: ..." starts the same kind of campaign as the New campaign page. A real campaign first shows an **Approve** card naming the format, the text and the accounts; nothing happens until you approve it, and declining posts nothing. A dry run needs no approval.
- **Ask how things went.** It can read the campaigns and the analytics.

The video folder is `data/generated/project-<id>` unless you set another under **Accounts → (project) → Settings**, for example a folder inside that project's own repository.

Each reply costs tokens on the key and model shown under the message box. Making a video costs one model request for the storyboard; rendering runs on your machine and costs nothing.

## AI assist while posting

Off by default. Turn it on in **Settings**. It uses the key that is in use.

Tokens are only spent on three small, single-shot requests:

| When | What is sent | Then |
| --- | --- | --- |
| A scripted step cannot be found | The step's goal and a short list of the buttons and fields on the page (no screenshots) | The selector that worked is saved, so the same fix is free next time. At most 6 calls per post. |
| You press **Adapt with AI** on a video | That video's title, description and hashtags | The per-platform text is saved for you to review and edit |
| A post's numbers cannot be read by the script | The first 6,000 characters of the post page's text | The numbers are stored like any other reading |

## Analytics schedule

**Analytics → Collect automatically** sets how often ReelPilot opens each published post and reads its numbers: every hour, every 12 hours (the default), every 24 hours, or **Off**. The setting is per user and covers all of that user's projects. **Collect now** reads everything in the current project straight away, and each campaign has its own **Collect** button. A new post also gets a first reading a few minutes after it is published, unless the schedule is off.

Reads only happen while ReelPilot is running. Each one opens the post's page with the account that posted it, so an hourly schedule on many posts means a lot of page loads on those accounts; 12 or 24 hours is plenty for most uses.

## Command line

For scripts and coding agents: one command starts campaigns, so an agent does not spend tokens driving a browser.

```bash
npx reelpilot login <token>        # create the token in Settings → API tokens
npx reelpilot projects
npx reelpilot upload --project seedhub --dir ~/Code/seedhub/marketing/shorts --platforms instagram,tiktok,youtube --dry-run --wait
npx reelpilot upload --project seedhub clip.mp4 --as picture --platforms instagram,x
npx reelpilot post --project seedhub --text "We just shipped investor matching." --hashtags "#startup"
npx reelpilot status --project seedhub
npx reelpilot analytics --project seedhub
```

`upload` starts one campaign per video and `post` starts a text-only campaign. Both go to every connected account in the project that takes the format, unless `--platforms` narrows it. Other flags: `--dry-run`, `--at <ISO time>`, `--wait` (print each result and exit non-zero if any post did not publish). The same HTTP API is in [`server/api.js`](server/api.js); send the token as `Authorization: Bearer rp_...`.

## Configuration

Set these as environment variables before `npm start`.

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `4747` | Port on `127.0.0.1` |
| `REELPILOT_DATA` | `./data` | Database, browser profiles, uploaded media, screenshots |
| `CHROME_PATH` | auto-detected | Path to Chrome or another Chromium-based browser |
| `REELPILOT_CONCURRENCY` | `2` | How many accounts may have a browser working at once |
| `REELPILOT_SPACING` | `20` | Seconds to wait between two posts on the same account |
| `REELPILOT_HEADLESS` | `0` | `1` hides the browser while posting |
| `REELPILOT_HEADLESS_METRICS` | `1` | `0` shows the browser while analytics are read |
| `REELPILOT_SANDBOX` | `1` | `0` removes the Sandbox platform |

## Your data

Everything lives in `data/` (git-ignored): `reelpilot.db` (SQLite), `profiles/` (one Chrome profile per account, which holds your platform sign-ins), `media/`, `generated/` (videos the assistant made, one folder per project), `pictures/` (the frame used by each picture campaign), `thumbs/`, `shots/` and `secret.key`. Treat `data/` like a password vault: anyone who can read `profiles/` can use those sign-ins. Back it up to keep your history; delete it to start over. Removing an account in the dashboard deletes its profile folder.

User passwords are stored as scrypt hashes. Sessions are HTTP-only cookies. The server refuses requests whose `Host` is not this machine.

## Tests

```bash
npm test            # captions, campaign planning, number parsing, caption sheets, encryption, storyboards
npm run test:e2e    # full pipeline against the Sandbox in headless Chrome (needs ffmpeg)
```

The end-to-end run starts video, picture and text-only campaigns, changes the analytics schedule, and has the assistant make a video and post it after approval. Its model is replaced by a scripted stand-in (`test/standin-model.mjs`, loaded through `REELPILOT_AI_STANDIN`), so the tests need no API key and spend no tokens.

## Project layout

```
server/
  index.js          HTTP server
  api.js            REST API (projects, accounts, videos, campaigns, posts, analytics, chats, settings)
  auth.js           users, sessions, API tokens, request guard
  worker.js         the queue: connect, post, scheduled analytics reads
  browser/          Chrome launcher and the step runner
  platforms/        one file per platform, plus the Sandbox
  captions.js       per-platform text
  llm.js            saved keys, models and the small AI-assist calls (Anthropic SDK)
  assistant.js      the Home assistant: its tools, the approval step, the chat loop
  library.js        adding videos and starting campaigns (shared by the API and the assistant)
  studio/render.js  storyboard to MP4 (headless Chrome frames piped to ffmpeg)
  media.js          ffprobe, thumbnails, pictures from a video, caption sheets
  sandbox-site.js   the pretend social network
public/             the dashboard (no build step)
bin/reelpilot.mjs   command line client
```

## Not built yet

- Hosting: this is a single-machine app. Running it as a hosted service needs a different way to hold browser sessions.
- Your own photos (pictures come from a video frame), carousels, YouTube thumbnails and playlists, TikTok and Instagram cover selection, per-post privacy settings.
- Providers other than Anthropic for the assistant and AI assist.
- Videos beyond animated text, pictures and music: no screen recordings, voice-over or stock footage yet.
