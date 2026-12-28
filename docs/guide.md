# User guide

A full walkthrough of every feature — from first launch to advanced collaboration.

## Getting started

### Installation

Pre-built installers for macOS (Apple Silicon), Windows (x64), and Linux (x64) are available on the [releases page](https://github.com/tomcardoso/sourcerer/releases/latest).

**macOS:** Download the `.dmg` and follow the standard installation steps. Because the app is not distributed through the Mac App Store, macOS may block it on first launch — right-click the app and choose **Open** to bypass the Gatekeeper warning.

**Windows:** Download the `.exe` installer and run it. Windows Defender SmartScreen may warn you because the app is not widely distributed — click **More info → Run anyway** to proceed.

**Linux:** Download the `.AppImage` file. Make it executable and run it:

```
chmod +x Sourcerer-*.AppImage
./Sourcerer-*.AppImage
```

On Ubuntu 22.04 and later, AppImage requires `libfuse2`, which is not installed by default. Install it with: `sudo apt install libfuse2`

### First launch

The first time you open Sourcerer, setup happens in two steps.

**Step 1 — Vault location.** Choose where to store your vault. The vault is a self-contained `.sourcerer` bundle — a folder containing the encrypted database, key file, and screenshots. On macOS, Finder shows it as a single opaque file. You have three options:

- **Choose a folder…** — opens a dialog to name and place the bundle. Recommended if you want full control over where your data lives, or plan to carry it to another machine.
- **Open existing vault…** — for reinstalls or moving from another computer. Point Sourcerer at your existing `.sourcerer` bundle and the app will go straight to the unlock screen.
- **Use default location** — places the vault in your system's application data folder without prompting (`~/Library/Application Support/sourcerer` on macOS).

**Step 2 — Profile and password.** Enter your name, email address, and master password.

- **Your name** — used to attribute interactions and project membership
- **Email address** — used as your identity in shared projects
- **Master password** — used to derive the encryption key

> **The master password cannot be recovered.** There is no reset mechanism and no fallback. If you forget it, your data is gone. Choose a passphrase — four or more random words are easier to remember and just as strong as a complex string.

### Unlocking

Every time you open Sourcerer, you will be prompted for your master password. The app derives the encryption key fresh each time — the key is never stored anywhere. If the password is wrong, the database cannot be opened.

Sourcerer says **Incorrect password** only when the vault rejected the key. If something else goes wrong while unlocking (for example, a damaged installation, or a problem updating your vault for a new version of the app), it says so instead, and offers to export a [diagnostics report](#diagnostics-report) for reporting the problem.

The app can be set to lock automatically after a period of inactivity. See [Settings](#settings) for details.

## Your contacts

### Adding a contact

Click **New contact** from the contacts view or from within a project. The minimum required field is a name. All other fields are optional but useful for outreach tracking and deduplication.

### Contact fields

Each contact can hold:

- **Name**, **organisation**, and **title / role**
- **Notes** — a freeform scratchpad, private to you: not sent to collaborators on shared projects, and left out of sanitised exports. To tell collaborators something, use [shared notes](#shared-notes-and-tags)
- **Email addresses** — as many as needed; mark one as primary
- **Phone numbers** — with labels (mobile, work, etc.); extensions are preserved (e.g., `+1 202 456 1111 ext. 567`)
- **Messaging handles** — Signal, WhatsApp, Telegram, and others, with a type label
- **Links** — LinkedIn, X, Instagram, Facebook, personal website, or a custom label

### Editing a contact

Click **Edit** at the top of a contact's details, next to the close button, to change any of their fields. It opens the Global tab's edit form from either tab.

Two things don't need the full form:

- **Notes** — click **Edit** beside the Notes heading (or **Add notes…** if there are none yet) to change them where they are. **Save** keeps the change (or press ⌘↵ on a Mac, Ctrl+↵ elsewhere); **Cancel** or Esc leaves them as they were.
- **New details** — click **+ Add detail** at the top of the Global tab to add an email address, phone number, messaging handle or link. Pick the type, or type or paste the value and Sourcerer suggests one (an address with an @ is an email, a linkedin.com link is LinkedIn, and so on): check it before you add, since a phone number could as easily be for Signal or WhatsApp. Press Enter or **Add**; the row stays open for the next one, and **Done** or Esc closes it. Values are checked as the edit form checks them: an invalid email address, phone number or URL, or one the contact already has, can't be added, and if another contact already has the same email or number Sourcerer names them first and adds it when you press Add again. To change or remove an existing detail, use **Edit**.

### Staleness indicator

Contacts you have not touched in a configurable number of days are flagged with a visual indicator in the contacts list. The threshold is set in [Settings](#settings). This is useful for keeping a source list warm — especially contacts you are not actively working but want to stay in periodic touch with.

### Duplicate detection

Sourcerer continuously checks for likely-duplicate contacts using fuzzy name matching and exact email and phone signals. When duplicates are found, a badge appears in the contacts view.

Clicking the badge opens the deduplication panel, which shows each suspected pair side-by-side. For each pair you can:

- **Merge** — choose which record to keep as primary. The other record's emails, phones, links, project memberships, and interactions are moved to the surviving contact, then the duplicate is deleted.
- **Dismiss** — mark the pair as intentionally distinct (two people with the same name, for instance).

## Projects

### What is a project?

A project groups contacts for a specific story, investigation, or beat. Each contact can belong to multiple projects simultaneously, and each project membership is tracked independently — with its own status, priority, reporter, notes, and interaction log.

### Creating a project

Click **New project** in the sidebar. Give it a name. That is all you need to get started.

### Adding sources to a project

From inside a project, use **Add contact** to add an existing contact or create a new one. You can also add contacts to a project from the global contacts view using the bulk-select checkbox menu.

### Per-project fields

Every contact in a project has its own separate fields, independent of any other project:

- **Status** — where you are in the outreach process (see [Outreach](#outreach))
- **Priority** — how urgently you want to reach this contact
- **Theme** — a freeform label for grouping (e.g. "Government", "Industry source")
- **Reporter** — which reporter owns this relationship in this project
- **Outreach enabled** — toggle to include or exclude from reminder tracking

### Reporter attribution

Multiple reporters can be assigned to the same contact within a project (e.g. if two reporters are jointly working a source). If the same contact is independently assigned to two reporters who are not collaborating, a conflict indicator will appear to flag the overlap.

### Shared projects

See [Collaboration](#collaboration) for details on shared projects.

## Outreach

### Status workflow

Each contact in a project has a status that tracks where you are in the outreach process. The available statuses are:

| Status | Meaning |
| --- | --- |
| Not yet contacted | Default. No outreach has been made. |
| Contacted, no reply | You have reached out but received no response. |
| In dialogue | An exchange is ongoing. |
| Interview arranged | A meeting or call is scheduled. |
| Interviewed, off-record | Interview completed, off the record: you agreed not to publish what was said. |
| Interviewed, on-record | Interview completed, on the record: you can quote and name the source. |
| Declined | Contact has declined to participate. |
| Declined, door open | Declined for now but may reconsider. |
| Referred to comms | Contact has directed you to a press or communications office. |
| Ghosted | Contact stopped responding after initial engagement. |
| Do not contact | Contact has asked not to be reached out to again. |

### Priority and reminder intervals

Priority controls how frequently Sourcerer reminds you to follow up on a contact. The intervals are fixed:

| Priority | Reminder interval |
| --- | --- |
| Critical | Every 7 days |
| High | Every 14 days |
| Medium | Every 28 days |
| Low | Every 60 days |
| Monitor-only | No automatic reminder |

Reminders appear in the **Reminders** view, and Sourcerer fires a desktop notification when a reminder becomes overdue. You can also subscribe to upcoming reminders as a calendar feed — see [Settings](#settings).

Sources marked **Do not contact** or **Declined** in a project never get automatic reminders for it, whatever their priority. If you change the status later, reminders resume. Reminders you set yourself are not affected.

### Logging interactions

Each project membership has an interaction log. Every entry records the date, which reporter made the contact, and a freeform note. The log is included in full exports but stripped from sanitised exports.

The interaction log is also used to calculate the _last contacted_ date, which drives the staleness indicator and reminder schedule.

When you log an interaction with a contact whose status is **Not yet contacted** or **Contacted, no reply**, Sourcerer offers to update their status. It suggests the next status in the list above (**Contacted, no reply** after **Not yet contacted**, then **In dialogue**), but you can pick any other status except **Not yet contacted**, or dismiss the suggestion.

### Unsaved changes

If you've typed something in a contact's details and not saved it yet — an edit to the contact or its notes, a detail you were adding, a log entry, a reminder, a draft, a tag or a project's theme — and then do something that would throw it away, such as switching between the Global and Project tabs, choosing another project, closing the details, opening another contact or going to another view, Sourcerer asks first. You can save what you typed, discard it, or keep editing.

### Manual reminders

In addition to automatic priority-based reminders, you can set a manual reminder on any contact in any project. A manual reminder has a due date and an optional note. Manual reminders appear in the Reminders view alongside automatic ones.

## Mentions

### Google Alerts feeds

You can attach one or more [Google Alerts](https://www.google.com/alerts) or Google News RSS feeds to any contact — for example, an alert for a person's name. While the app is unlocked, Sourcerer checks these feeds in the background and lists new articles in the **Mentions** view, under the contact they belong to. Other kinds of RSS feed are not accepted.

To get a feed URL, create an alert at google.com/alerts, click **Show options**, set **Deliver to** to **RSS feed**, create the alert and copy the feed's URL. Then edit the contact and paste the URL under **Alert RSS Feeds**.

Feeds are checked every 6 hours by default; you can change how often in Settings. To check straight away, click **Fetch now** in the Mentions view.

### The Mentions view

The Mentions view lists every article found for your contacts, grouped by contact, with unread articles first. Each item shows the headline, the website it was published on, and when it was published. You can mark items as read or dismiss them.

### Wayback Machine snapshots

When saving a website link on a contact, Sourcerer can optionally submit it to the [Internet Archive's Wayback Machine](https://web.archive.org). This creates a permanent public snapshot of the page so you have a record even if the original URL disappears. The snapshot URL is saved to the contact and shown alongside the link.

Wayback archiving uses the [Save Page Now 2 (SPN2) API](https://docs.google.com/document/d/1Nsv52MvSjbLb2PCpHlat0gkzw0EvtSgpKHu4mk0MnrA/), which requires free Archive.org S3 API keys. To set up archiving:

1. Create a free account at [archive.org](https://archive.org).
2. Visit [archive.org/account/s3.php](https://archive.org/account/s3.php) to generate your access key and secret key.
3. In Sourcerer, go to **Settings → Website archiving**, enable the toggle, and enter both keys.

Archiving only fires for generic website links — social media profile URLs (LinkedIn, X, Instagram, Facebook) are excluded. Note that submitted URLs become public records on archive.org.

## Import & export

### Importing from CSV

You can import contacts from a CSV file. The only required column is **Name**. Other supported columns include: `Organization`, `Title`, `Notes`, `Email`, `Phone`, `LinkedIn`, `X`, and `Website`.

For fields that can hold multiple values (emails, phones, websites), use semicolons to separate values within a single cell:

> **Example:** A cell in the Email column reading `alice@example.com;alice@work.com` will create two email addresses on the imported contact.

On import you can choose whether to add contacts to a specific project.

### Importing from vCard (.vcf)

You can import contacts from a .vcf file exported by Apple Contacts, Google Contacts, or any standard address book. Both single-contact and multi-contact files are supported. The following fields are imported: `FN` (name), `ORG` (organisation), `NOTE` (notes), `EMAIL`, `TEL` (phone, normalised to international format), and `URL` (website links).

Contacts with a name or email matching an existing record are skipped. Duplicate fields within a single vCard entry are deduplicated automatically.

### Exporting contacts

Contacts can be exported from the global contacts view or from within a project. Three formats are available:

- **CSV** — one row per contact, with interaction logs as a newline-separated field
- **Excel (.xlsx)** — same structure as CSV, formatted for spreadsheet apps
- **vCard (.vcf)** — standard contact format, importable into address book apps

### Sanitised export

The sanitised export mode strips **notes** and the **interaction log** from every contact. It is available when you export a project as CSV or Excel. The file still includes contact details and each source's reporter, theme, priority, status and date of first outreach, so check it before you share it.

### Printing a contact sheet

From any contact's detail panel, click the print icon to open a formatted contact sheet in the system print dialog. The sheet includes the contact's name, organisation, all contact details, their project memberships, your notes, any shared notes, and the interaction log. Check it before you hand it to anyone else.

## Browser extension

The Sourcerer browser extension lets you capture full-page screenshots, save selected text as contact fields, and add new contacts — all without leaving your browser. It works in Chrome, Edge, Brave, Arc, and Firefox. See the [extension guide](extension.html) for full details.

### Installation

**Chrome / Edge / Brave / Arc:** [Install from the Chrome Web Store](https://chromewebstore.google.com/detail/sourcerer/pipgdnekoknjbghnmhilapocpchdcadm)

**Firefox:** [Install from Firefox Add-ons](https://addons.mozilla.org/en-CA/firefox/addon/sourcerer-for-journalists/)

See the [extension guide](extension.html) for connection instructions and full feature details.

### Connecting

Click the Sourcerer icon in the browser toolbar. If this is your first time, click **Connect to Sourcerer** — an approval prompt will appear in the app. Click **Approve**. The connection persists across app restarts, but must be re-granted after the app is locked — either by the auto-lock timer or manually.

### What you can do

- **Save screenshot** — captures the full current page and queues it for assignment to a contact in the app.
- **Save selection to contact** — select text on any page first, then open the popup. You can save it as an email, phone number, or note on any existing contact.
- **New contact** — create a contact directly from the popup without switching to the app.
- **Right-click menu** — select text on any page, right-click, and choose _Save to Sourcerer_ to go straight to the save or new-contact screen.

## Settings

### Vault location

The vault location section shows the path to your current `.sourcerer` bundle. Click **Move vault** to relocate it — Sourcerer copies the database, key file, and screenshots to the new location, updates its internal config, and locks the app so the next unlock reads from the new path. The old vault is deleted after a successful copy.

If you choose a location inside a cloud-synced folder (Dropbox, OneDrive, iCloud Drive, Google Drive, or Box), Sourcerer will warn you that opening the vault on more than one device at the same time may corrupt the database. The vault is a live SQLite file, not a document — simultaneous writes from two machines are not safe.

### Changing your master password

Sourcerer re-encrypts the entire database with a new key derived from your new password. All database pages are re-written. If you open the same vault on other machines, use the new password there too. Shared projects are not affected: each has its own key.

### Auto-lock

Set a timeout (in minutes) after which Sourcerer will lock itself if no interaction is detected. Set to zero to disable auto-lock. When locked, the encryption key is cleared from memory and you must re-enter your password to continue.

### Staleness threshold

Configure how many days of inactivity cause a contact to be flagged as stale. The default is 90 days.

### Panic wipe

The panic wipe button irreversibly destroys:

- The encrypted database
- The salt file
- All stored screenshots
- The diagnostics event list (see [Diagnostics report](#diagnostics-report))

Clicking the button reveals a confirmation step that requires you to type **WIPE** before destruction begins. If you have a backup, it will not be affected — and unlike the live database, the backup embeds its own salt so it can be restored with just your password.

> **This cannot be undone.** Once you confirm, data is gone. Only use panic wipe when you need the data gone immediately.

### Backup and restore

The backup function exports an encrypted copy of your vault: the database, its salt and your screenshots. The backup uses the same master password as the current database. Store backups somewhere separate from the live vault — on an encrypted external drive or in a password-protected archive.

To restore, select a backup file. Sourcerer will validate the backup before overwriting the live database. The backup must have been made with the same password (or a password you still know).

> **Backup size limit:** Sourcerer will not restore a backup file larger than 512 MB, as a safeguard against accidentally selecting the wrong file.

### Automatic backup

Sourcerer can back up your vault automatically once per day. In Settings, enable auto-backup, choose a destination folder, and set how many backup files to keep (the oldest are pruned once the limit is reached). A backup also runs automatically when you quit the app, if auto-backup is enabled and a destination is set.

### Redaction mode

Press **Ctrl+Shift+R** at any time to toggle redaction mode. While active, it blurs names and organisations in contact lists, the name, organisation, contact details and notes in a contact's panel, and project names in the sidebar. This is useful when working in a public place.

It does not blur everything. Reminders, Mentions, Timeline, Search, interaction logs, tags and the project name at the top of a project stay readable, so avoid those when other people can see your screen.

Press the shortcut again to disable it.

### Phone number country

Sourcerer normalises all phone numbers to international format (e.g. `+1 202 555 0100`) using a default country for numbers entered without a country code. The default is **Canada (CA)**. If you are based in a different country, update this setting so that locally-formatted numbers are parsed correctly. You can find it in Settings under **Phone number country**. Choose the two-letter country code that matches where your contacts are primarily located.

### Calendar feed

Sourcerer can expose your upcoming reminders as a calendar feed, which you can subscribe to from any local calendar app (Apple Calendar, Outlook, Thunderbird, and others). Copy the calendar URL from Settings and paste it into your calendar app's “Subscribe to calendar” dialog. The feed is served over `http://` on your local machine — it is only accessible while Sourcerer is running, and only from this computer. Each entry includes the contact's name, the project's name and any reminder note, and your calendar app keeps its own copy outside your encrypted vault. The feed URL contains a token — if you believe it has been compromised, click **Regenerate token** to invalidate the old URL.

## Collaboration

### How shared projects work

Sourcerer supports lightweight file-based collaboration. A shared project is simply a second SQLCipher database file stored somewhere two or more people can access — a shared Dropbox folder, a team OneDrive, or a network drive.

Each shared project has its own encryption key, separate from anyone's master password. When you create the project, Sourcerer shows you a **setup link** that contains this key. Send the link to your collaborators over a secure channel, such as Signal: anyone who has both the link and the shared file can read the project.

To join, a collaborator clicks **Join shared project**, pastes the setup link, and locates the shared file on their computer. They keep using their own master password for their own vault.

> **Never share your master password.** Nobody needs it to join a project, and it opens your entire vault and your backups.

### Sync behaviour

Sourcerer polls the shared file every two minutes. Changes are merged on a last-write-wins basis using `updated_at` timestamps — if two people update the same contact record at almost the same time, whichever save happened last will win.

Because sync is file-based, it only works when both users are online and the shared folder is in sync. If the cloud folder is paused or offline, changes will not propagate until connectivity is restored.

### What "sync" does and doesn't promise

Shared projects work by putting one database file in a folder your cloud provider keeps in step across machines. That is what makes collaboration possible without any Sourcerer server ever seeing your data — but it is worth being precise about what it can and cannot do.

**The practical rule: avoid two people editing the same project at the same moment.** Work a few minutes apart and everything merges cleanly. Changes normally appear on the other person's machine within a couple of minutes.

The reason for that rule is that cloud providers sync whole files. They do not merge two versions of a file — when two people save inside the same upload window, the provider keeps one version and sets the other aside.

> **About "conflicted copies":** Dropbox and OneDrive will sometimes leave a second file next to your `.sourcerer` project, named like _"project (Tom's conflicted copy 2026-07-20).sourcerer"_ (Dropbox) or _"project-TOMS-LAPTOP.sourcerer"_ (OneDrive). iCloud Drive can do the same with a number added, like _"project 2.sourcerer"_. That means two people saved at once, and the changes in that copy didn't make it into the main file. You don't need to do anything with it: on its next sync, whichever machine finds the copy first adds the changes in it to the shared project, then deletes it. Sourcerer only treats a file as a copy if it opens with the project's own key, so other files in the folder are left alone. If a collaborator is still on an older version of Sourcerer and their machine finds the copy first, it deletes the copy without adding its changes, so some of the other person's recent edits may be missing. Ask everyone sharing a project to update.

One more caveat: because there is no server, deciding "which save was last" relies on the clocks of the machines involved. If someone's computer clock is significantly wrong, their older change can beat a newer one. This is rare, but it is the reason the app can't promise perfect ordering.

### What is and isn't synced

Shared projects sync the project's contacts and their details, along with each contact's status, priority, theme, lead reporter and interaction log.

Reminders, screenshots, message drafts and any additional reporters assigned to a contact are not synced. They stay in your own vault.

> **Not synced:** A contact's notes and tags are private to you and are never written to the shared file. Whether you've seen or dismissed a news alert is also personal to your own installation — marking an alert as read doesn't clear it for your collaborators.

### Shared notes and tags

A contact in a shared project has two kinds of notes and tags:

- **Notes** and **Tags**, in the contact's Global tab, are private to you.
- **Shared notes** and **Shared tags**, in the Project tab, are seen by everyone on that project, and anyone on it can change them. They stay in that project, even if the contact is also in another shared one. Sourcerer shows who last edited the shared notes. If two people edit them at the same time, the last version saved replaces the other.

In a project's contact list, the Tags column shows both kinds, and the notes filter searches both.

### Caveats

- There is no live conflict resolution UI — last-write-wins is silent.
- Everyone keeps their own record of a contact, and the project holds a shared copy. If a collaborator deletes a contact, or merges it into another, it leaves the shared project for everyone, but your own record of it stays, along with your notes, your tags and your other projects.
- Removing a contact from a shared project takes its details and interaction log out of the shared file on the next sync, so someone who joins later won't receive them. Collaborators who had already synced keep their own copy.
- A contact's details, such as emails, phones, handles and links, follow it between shared projects. If you add a phone number to a contact who is in two of them, both teams receive it.
- Everyone sharing a project needs Sourcerer 0.2.8 or later. Once one person has updated, older versions can't open the shared file and ask to be updated.
- The shared database file is encrypted with SQLCipher — anyone who gains access to the file still needs the project's key, which is in the setup link, to read it.

## Reporting a problem

### Diagnostics report

**Help → Export Diagnostics Report…** builds a short text report to attach to a [bug report](https://github.com/tomcardoso/sourcerer/issues). It works whether the app is locked or unlocked, so you can use it when the vault won't open. The unlock screen also offers it when unlocking fails for a reason other than the password.

The report holds:

- the Sourcerer version, whether it is an installed or development build, and whether the vault is locked
- your operating system and its version, the CPU architecture, and the versions of the components Sourcerer is built on
- whether the database engine and the password hashing component load and work
- facts about the vault files: whether each is present, its size as a range (such as "1 to 10 MB"), whether the vault is in the default location, which sync service it is in (iCloud Drive, Dropbox and so on), and, while unlocked, the database's version number
- the last 100 recorded events, such as app starts, unlocks, refused passwords and errors, each with its time to the minute in UTC. An error is recorded as its kind (for example, "a native module was built for a different Node/Electron version"), its error code, and the places in Sourcerer's own code where it happened

It never holds your password or keys, anything stored in your vault (names, email addresses, notes, projects), the name of any file or folder, or the text of an error message. Error messages can include your account name and file paths, so the report records only what kind of error it was. The report is built from a fixed list of facts, so a field added to Sourcerer later can't end up in it by accident.

The dialog shows the whole report before you save or copy it. Read it before you share it: it still says roughly when you used the app, and which sync service your vault is in.

The event list is kept in a small file named `diagnostics-trace.json` in Sourcerer's own data folder, outside your vault, and holds only what the report shows.
