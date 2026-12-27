# ReelPilot

Post a video, a picture or a text update to all your social accounts in one go, then see how every post does.

You start a **campaign** once and ReelPilot sends it to Instagram, TikTok, YouTube, X and LinkedIn for you. It runs on your own computer and posts through your own signed-in browser, so there are no platform API keys to apply for and your passwords never leave your machine.

**[Watch the 3-minute walkthrough](public/walkthrough.mp4)** (press "View raw" to download it if it does not play in the browser). The same video is inside the app: click your initial at the top right → **Walkthrough**.

![The Campaigns page: each campaign with one post per account](docs/screenshots/campaigns.png)

## What it does

- **Projects.** One project for each brand or client. Each has its own accounts, videos, campaigns and numbers.
- **Accounts.** Connect as many accounts as you manage. Each one stays signed in, in its own Chrome profile. You sign in yourself, once, in a normal Chrome window.
- **Campaigns.** One thing to say, sent to the accounts you pick. Each account gets one post, as a **video**, a **picture** taken from the video, or **text only**.
- **Warm-up (optional).** Before an account posts, ReelPilot can watch that account's feed for a few minutes and like a few clips, the way you would before posting.
- **Live status.** Every post shows where it is. If one fails, the rest still go out; you retry that one, or post it yourself and paste the link.
- **Analytics.** Views, likes, comments and shares are read from each post every hour, every 12 or 24 hours, or when you press a button.
- **Earlier posts.** ReelPilot can read in the posts that were already on an account before you connected it, so the numbers cover your whole account and not just what ReelPilot sent.
- **Suggestions.** After each analytics run ReelPilot tells you what your own numbers say to post next.
- **Draft campaigns (optional).** Press **Write 1**, **5** or **10** and AI writes that many complete campaigns from your analytics. They wait as drafts; you press **Launch**. It needs your own Anthropic API key.
- **Assistant (optional).** A chat on the Home page that makes simple videos and starts campaigns for you. It needs your own Anthropic API key.

## 1. What you need

| | |
| --- | --- |
| **Node.js 20 or newer** | Free, from [nodejs.org](https://nodejs.org) (take the LTS version). |
| **Google Chrome** | The normal Chrome you already have. |
| **ffmpeg** (optional) | Needed for picture posts, thumbnails and the assistant's videos. On a Mac: `brew install ffmpeg`. |

ReelPilot was built and tested on a Mac. Windows and Linux should work but have not been tested yet.

## 2. Get it and start it

**Get the code.** Either press the green **Code** button on GitHub → **Download ZIP** and unzip it, or:

```bash
git clone https://github.com/George-Freedland/reelpilot.git
```

**Start it.** Pick one:

- **Mac:** double-click **`Start ReelPilot.command`** in the folder. The first time, macOS may say it is from an unidentified developer: right-click the file → **Open** → **Open**.
- **Windows:** double-click **`Start ReelPilot.bat`**.
- **Any system, in a terminal:**

  ```bash
  cd reelpilot
  npm install
  npm start
  ```

The first start installs what ReelPilot needs (a minute or two). Then it opens **http://127.0.0.1:4747** in your browser. Keep the window that started it open while you use ReelPilot.

**A desktop icon (optional).** Run this once in the folder and a ReelPilot icon appears on your Desktop. Clicking it starts ReelPilot in the background and opens it; stop it again under **Settings → Stop ReelPilot**.

```bash
npm run desktop-icon
```

**Updating later.** Download the ZIP again (keep your `data` folder), or run `git pull` and then `npm install` in the folder.

## 3. First steps

1. **Create your user.** On the first screen choose **Create account**. This user exists only on your computer.
2. **Create a project** for the brand you post for. Add more from the project menu at the top.
3. **Accounts → Add account**, once per social account, then press **Connect**. A Chrome window opens on that site's sign-in page. Sign in as you normally do, including any two-factor code. The window closes by itself when you are in.
4. **Videos → Add videos**, or import a folder. Give each a title, text and hashtags (see [Captions](#captions)). Skip this for text-only posts.
   Tick **Include existing posts in analytics** when you add an account and its earlier posts are read in right after you connect it. For an account you already added, press **Import existing posts** next to it.
5. **Campaigns → New campaign.**
   - Pick a video, or **Text only**.
   - Check the title, text and hashtags.
   - Tick the accounts. For each one choose **Video**, **Picture** or **Text only**, and tick **Warm up first** if you want it.
   - Tick **Dry run** the first time: ReelPilot does every step on the real site and stops before the final post button. Open the post afterwards to see a screenshot of what would have gone out, then press **Post for real**.
6. **Campaigns** shows every campaign with its posts and their progress.
7. **Analytics** fills in once posts are published. Choose how often numbers are collected at the top of that page.

To try all of this without touching a real account, add an account on the **Sandbox** platform. It is a pretend social network built into ReelPilot.

![The new campaign form: a format and a warm-up choice per account](docs/screenshots/new-campaign.png)

## Campaigns and formats

Everything is a tree: **project → campaigns → posts**. A campaign has one post per account, and each post has its own format.

| Platform | Video | Picture | Text only | Warm-up feed | Numbers read back |
| --- | --- | --- | --- | --- | --- |
| Instagram | Reel | Photo post | no | Reels | views, likes, comments |
| TikTok | Video | no | no | For You | views, likes, comments, shares, saves |
| YouTube | Video (vertical clips up to 3 min become Shorts) | no | no | Shorts | views, likes, comments |
| X | Post with video | Post with picture | Post (280 characters) | none | views, likes, replies, reposts, bookmarks |
| LinkedIn | Feed post with video | Feed post with photo | Feed post | none | impressions, reactions, comments, reposts |
| Sandbox | Local test post | yes | yes | test feed | views, likes, comments, shares |

- A **picture** is one frame of the campaign's video. You choose the moment, in seconds, and see a preview. Instagram crops pictures taller than 4:5.
- A campaign can be **scheduled**. ReelPilot has to be running, on a computer that is awake, at that time.
- On YouTube a dry run leaves a private draft in YouTube Studio, because Studio saves the upload as soon as it starts. Delete it there when you are done.

### Warm-up

Tick **Warm up first** on any account whose platform has a feed, and set the length (1 to 15 minutes). Before that account's post goes out, ReelPilot opens its Reels, For You or Shorts feed in the account's own window, stays on each clip for a few seconds, and moves on. With **Like a few clips** ticked it likes up to 3 along the way. It never comments, follows or messages. A dry run skips the warm-up, and a retry within half an hour does not repeat it.

This is automated activity on your account. Every platform's terms restrict that, and accounts can be limited for it. Keep warm-ups short, and decide for yourself whether to use them.

### When a post does not go out

A campaign keeps going when one post fails. Each post ends in one of these states:

| Status | Meaning | What to do |
| --- | --- | --- |
| Queued / Scheduled | Waiting for its turn or its time. | Nothing. |
| Posting | A browser is working on it, or warming up first. | Nothing. Press **Cancel** to stop it. |
| Published | The platform confirmed the post. | If no link was read back, paste it in the post's details to get its numbers. |
| Dry run OK | Every step worked and it stopped before the post button. | **Post for real**. |
| Failed | A step could not be completed before posting. Nothing was published. | **Retry** sends just that one again. Or post it yourself and press **Posted by hand** to paste the link. |
| Signed out | The account's sign-in expired. | Connect the account again, then **Retry**. |
| Check needed | The post button was clicked but the post could not be confirmed, so it may or may not be live. | Look at the account, then say whether it went out. ReelPilot never retries these by itself, so nothing is posted twice. |

A post you finish by hand counts like any other: once it has a link, its numbers are collected with the rest. Every post keeps a step-by-step log and a screenshot of where it stopped.

## Analytics and suggestions

![Analytics: the schedule, suggestions and totals](docs/screenshots/analytics.png)

**Analytics → Collect automatically** sets how often ReelPilot opens each published post and reads its numbers: **every hour**, **every 12 hours** (the default), **every 24 hours**, or **Off**. **Collect now** reads the current project straight away, and each campaign has its own **Collect** button. A new post also gets a first reading a few minutes after it goes out. Numbers are shown in total, over time, per platform, and per campaign with each post underneath.

Collection only happens while ReelPilot is running. Each reading opens the post's page with the account that posted it, so hourly collection on many posts means many page loads on those accounts; 12 or 24 hours is plenty for most uses.

**What to post next.** The same job that collects the numbers then works out suggestions from them and shows them at the top of Analytics, for example:

- which platform to lead with, and where viewers react the most;
- which campaign to repeat, and what it had in common (format, length, hashtags);
- whether videos, pictures or text do best, and whether shorter clips win;
- which time of day works, and whether the warm-up is paying off;
- a post that is still gaining views, an account you have not used yet, or a gap in posting.

These come straight from your numbers and cost nothing. They say so when there is too little data to compare. With **AI assist** turned on in Settings, a model also writes a few ideas for the next campaign from the same numbers, at most twice a day per project, on your own API key.

### Posts that were already on your accounts

Tick **Include existing posts in analytics** when you add an account, or press **Import existing posts** next to an account later. ReelPilot opens that account's own profile, lists its 30 newest posts and reads each one's numbers. Nothing is changed on the platform.

- They appear at the **bottom of Analytics** under **Earlier posts**, one group per account, most viewed first. They are kept apart from your campaigns and their totals.
- The suggestions count them, so a new project has something to go on from the first day ("Build on your top earlier post…").
- Their numbers are read again once every 7 days by the same schedule. **Check for newer posts** picks up anything you posted by hand since; posts ReelPilot sent are never added twice.
- **Remove** on a group takes those posts out of ReelPilot only.

### Draft campaigns written by AI

On **Campaigns** (and under the suggestions in Analytics) press **Write 1**, **Write 5** or **Write 10**. A model reads the project's numbers, including the earlier posts, plus your video library and connected accounts, and writes that many campaigns. Each draft has:

- a name and one line on **why**, pointing at the numbers it comes from;
- the title, text and hashtags;
- a format (video, picture or text only) and the accounts that can take it;
- a video: one from your library that has not been posted yet, or a new one that ReelPilot makes from the scenes the model wrote (this takes a minute per video, and needs ffmpeg).

Nothing is posted until you say so. On each draft: **Launch** starts it as a normal campaign, **Dry run** rehearses it, **Edit** opens it in the campaign form so you can change anything first, and **Remove** throws it away.

This runs on your own Anthropic API key (**Settings → API keys**); writing 10 campaigns is one larger request, and **Settings → Token usage** shows what it cost. Read each draft before launching it: the model can be wrong about your product.

## Captions

Each video has a title, a description and hashtags, and a campaign starts with its video's text. Change it in the campaign form to say something else for that campaign; a text-only campaign has only what you type. ReelPilot shapes the text for each platform: YouTube gets the title and the description separately, Instagram, TikTok and LinkedIn get a hook, the text and the hashtags, and X is fitted into 280 characters with any link kept. You can write different text per platform under **Videos → Edit text**.

**Import folder** adds every video in a folder without copying it, and picks up captions from:

- a Markdown sheet in the folder, with a heading naming each file and `**Title:**`, `**Description:**`, `**Hashtags:**` under it, or
- `clip.json` (`{"title", "description", "hashtags"}`) or `clip.txt` (first line is the title) next to `clip.mp4`.

## The assistant and AI (optional)

ReelPilot posts and collects numbers without any AI. Four things use a model, and only if you add your own Anthropic API key under **Settings → API keys** (keys are encrypted on your disk and never shown again; save several and pick a model for each):

- **The assistant on Home.** A chat for the current project. Ask it to make a video ("a 20-second video on our winter menu, three points and a call to action"): it writes a storyboard of text scenes and ReelPilot renders an MP4 into the project's video folder. Ask it to post ("post it everywhere", "post this on X as text: ..."): a real campaign first shows an **Approve** card with the format, the text and the accounts, and nothing goes out until you approve. It can also read your campaigns, numbers and suggestions.
- **Draft campaigns.** **Write 1 / 5 / 10** on the Campaigns page; see [Draft campaigns written by AI](#draft-campaigns-written-by-ai).
- **AI assist** (off by default, **Settings**). When a step on a site cannot be found because the site changed, a model is shown a short list of the buttons on the page and picks the right one; the fix is remembered, so it costs nothing next time. It can also adapt a video's text per platform when you press **Adapt with AI**, read a post's numbers when the script cannot, and write the suggestions described above.
- **Settings → Token usage** shows what each of these has cost.

Without a saved key ReelPilot uses credentials already on the machine, if any (`ant auth login`, or `ANTHROPIC_API_KEY`; ant CLI: https://platform.claude.com/docs/en/cli-sdks-libraries/cli/quickstart).

## Your data and privacy

- Everything lives in the `data/` folder next to the code: the database, one Chrome profile per account (which holds your sign-ins), your videos, pictures and screenshots. Nothing is uploaded anywhere except what you post.
- Treat `data/` like a password vault: anyone who can read `data/profiles/` can use those sign-ins. Back the folder up to keep your history. Delete it to start over.
- The server listens only on `127.0.0.1`, so other computers cannot reach it. ReelPilot users are stored with hashed passwords, and each sees only their own projects.
- Each person runs their own copy with their own sign-ins. A copy of the code carries no accounts, videos or history.

## Command line

For scripts and coding agents: one command starts campaigns.

```bash
npx reelpilot login <token>        # create the token in Settings → API tokens
npx reelpilot projects
npx reelpilot upload --project "Corner Coffee" --dir ~/Videos/shorts --platforms instagram,tiktok,youtube --dry-run --wait
npx reelpilot upload --project "Corner Coffee" clip.mp4 --as picture --platforms instagram,x
npx reelpilot upload --project "Corner Coffee" clip.mp4 --warmup 3
npx reelpilot post --project "Corner Coffee" --text "Open late on Fridays from this week." --hashtags "#coffee"
npx reelpilot status --project "Corner Coffee"
npx reelpilot analytics --project "Corner Coffee"
```

`upload` starts one campaign per video and `post` starts a text-only campaign. Both go to every connected account in the project that takes the format, unless `--platforms` narrows it. Other flags: `--warmup <minutes>`, `--dry-run`, `--at <ISO time>`, `--wait` (print each result and exit non-zero if any post did not publish). The same HTTP API is in [`server/api.js`](server/api.js); send the token as `Authorization: Bearer rp_...`.

## Configuration

Set these as environment variables before starting.

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `4747` | Port on `127.0.0.1` |
| `REELPILOT_DATA` | `./data` | Database, browser profiles, media, screenshots |
| `CHROME_PATH` | auto-detected | Path to Chrome or another Chromium-based browser |
| `REELPILOT_CONCURRENCY` | `2` | How many accounts may have a browser working at once |
| `REELPILOT_SPACING` | `20` | Seconds to wait between two posts on the same account |
| `REELPILOT_HEADLESS` | `0` | `1` hides the browser while posting |
| `REELPILOT_HEADLESS_METRICS` | `1` | `0` shows the browser while analytics are read |
| `REELPILOT_SANDBOX` | `1` | `0` removes the Sandbox platform |

## How it works, and what has been checked

Each platform has a small script in [`server/platforms/`](server/platforms) that walks the site's own screens: open the composer, attach the video or picture, fill in the text, wait for the upload, press post, read back the link. ReelPilot starts a normal Chrome for the account's profile folder and drives it. Posting shows the window so you can watch or step in; analytics are read without one, except on X.

Sites change their pages often, so do a **dry run** per platform and format first. When a step cannot be found, the post stops with a screenshot and the name of the step.

| Platform | Checked on the real site so far |
| --- | --- |
| Instagram | Video published; picture checked by dry run; Reels feed browsed for the warm-up |
| X | Video published; picture and text only checked by dry run |
| YouTube | Video published; Shorts feed browsed for the warm-up |
| TikTok | Runs to the end, but TikTok accepted the test post and never showed it on the account, so it ended as "Check needed". Treat TikTok posting as unproven. For You feed browsed for the warm-up. |
| LinkedIn | Written from how the site is built; not yet run on the real site in any format |

Reading in existing posts was checked on real profiles for Instagram, X and YouTube (the list of posts with their dates and titles). The TikTok test account had no posts to list and LinkedIn has not been run, so treat those two as unproven. Draft campaigns are tested with a scripted stand-in for the model.

"Browsed for the warm-up" means the feed opened and moved from clip to clip with the like button found; liking on the real sites has not been exercised yet. The engine, all three formats, the warm-up, analytics, suggestions and the dashboard are covered by an end-to-end test against the Sandbox in real Chrome.

```bash
npm test            # captions, campaign planning, suggestions, drafts, number parsing, caption sheets, encryption, storyboards
npm run test:e2e    # the whole pipeline against the Sandbox in headless Chrome (needs ffmpeg)
node docs/make-walkthrough.mjs   # records the walkthrough video and the screenshots above, on made-up data
```

The tests replace the model with a scripted stand-in, so they need no API key and spend no tokens.

```
server/
  index.js          HTTP server
  api.js            REST API (projects, accounts, videos, campaigns, drafts, posts, analytics, chats, settings)
  auth.js           users, sessions, API tokens, request guard
  worker.js         the queue: connect, read in existing posts, warm up, post, scheduled analytics
  insights.js       suggestions worked out from a project's numbers
  drafts.js         draft campaigns: asking the model, making their videos, launching them
  browser/          Chrome launcher and the step runner
  platforms/        one file per platform, plus the Sandbox
  captions.js       per-platform text
  llm.js            saved keys, models and the small AI calls (Anthropic SDK)
  assistant.js      the Home assistant: its tools, the approval step, the chat loop
  library.js        adding videos and starting campaigns (shared by the API and the assistant)
  studio/render.js  storyboard to MP4 (headless Chrome frames piped to ffmpeg)
  media.js          ffprobe, thumbnails, pictures from a video, caption sheets
  sandbox-site.js   the pretend social network
public/             the dashboard (no build step) and the walkthrough video
bin/reelpilot.mjs   command line client
bin/desktop-icon.mjs  makes the desktop icon
```

## Not built yet

- Hosting: this is a single-computer app. Running it as a hosted service needs a different way to hold browser sessions.
- Installers: there is no packaged Mac or Windows app yet; you start it from the folder.
- Your own photos (pictures come from a video frame), carousels, YouTube thumbnails and playlists, cover selection, per-post privacy settings.
- Providers other than Anthropic for the assistant and AI assist.
- Videos beyond animated text, pictures and music: no screen recordings, voice-over or stock footage yet.

## License

[MIT](LICENSE). Use it, change it and share it freely; it comes with no warranty.
