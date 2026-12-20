# Setup guide for judges

This guide takes you from an empty Atlassian Cloud site to a checked launch draft in about 10 minutes.

You need:

- an Atlassian Cloud site with **Confluence** and **Jira**, where you are a **site admin**;
- a modern browser, signed in to that site.

Rovo is optional. The Confluence panel works without it (parts 1 to 3). Parts 4 and 5 need Rovo.

The app can start **5 new checks per site per day**. Showing an earlier check again is free and does not
count.

---

## Part 1: Install the app

1. Open the installation link given in the Devpost submission (it is not published in this repository).
2. Choose your site in the site list.
3. Keep both **Confluence** and **Jira** selected.
4. Read the permissions and click the install button.
5. When you are asked to connect **Jira**, accept: the claim checker reads the Jira release.
6. Wait until the installation has finished.

**You should see:** a message that the app is installed on your site.

If you open the demo data page (part 2) too early, it says **"App is not available. Please contact your
site-administrator to install the app."** That only means the installation has not finished yet: wait,
then reload the page.

Why the app asks for write and admin permissions: they are used **only** by the "Load demo data" page in
part 2, which creates a demo Jira project and Confluence space on an empty site. The claim checker itself
only reads. A Marketplace version would move the demo loader into a separate app.

---

## Part 2: Load the demo data

The demo data is a fictional company, Brambleway Software, and its product Wardloom: a Jira project
**WL** with release **3.0** (42 issues, some moved to a later release or closed as Won't Do), a Confluence
space **SHIFT** with three decision pages, and a launch blog draft with four planted mistakes.

7. Open this address, with your site name in place of `YOUR-SITE`:
   https://YOUR-SITE.atlassian.net/wiki/admin/forge/apps/8dd1fd07-e679-43ab-bd5f-1081b158a34d/6996c7a8-f4e5-4f2e-aaae-ad6d7333db9b/lans-demo-loader
8. Click **Load demo data**.
9. Wait until every step shows ✅.

**You should see:** a green box **Demo data loaded**, saying that release 3.0 is dated two weeks from today
(the next weekday if that falls on a weekend), with the links **Open the launch draft** and **Open Jira
project WL**.

If loading stops with an error, click the button again: finished steps are skipped.

---

## Part 3: Check the launch draft

10. Click **Open the launch draft**. Its text says Wardloom 3.0 is available on the release date from part 2.
11. Under the page title **Introducing Wardloom 3.0 (Draft)**, click **Check launch claims**.
12. If Atlassian asks you to allow the app to access your data, click **Allow access**.
13. In **Jira project**, choose **Wardloom (WL)**.
14. In **Release this page is about**, choose **3.0 (planned YYYY-MM-DD)**, with the date from part 2.
15. Under the buttons, the line says **This site: 5 of 5 new checks left today.**
16. Click **Check claims**.

**You should see:** "Finding the claims on this page…", then one row per sentence appearing as claims are
checked, with a progress bar, and the line now says **4 of 5 new checks left today**. A check takes about
2 minutes. When it is done:

- **4 sentences with mistakes** (red), opened automatically:
  - automatic approval of shift swaps ("managers never have to step in");
  - two-way calendar sync (moved to release 3.1);
  - "up to 500 staff" (the supported limit is 250);
  - holiday pay rates in the labor cost estimate (closed as Won't Do);
- **2 unverified** sentences ("3x faster on mobile", "cut scheduling time by 40%"): nothing in the release
  proves or disproves them;
- **12 OK** (including the release date), and **1 opinion** that is not checked.

Click **Details** on any row to see the reason and the word-for-word evidence, with links to the Jira
issue or Confluence page it comes from. A mistake is only reported after a second, independent check
agreed with it: for "up to 500 staff" you see **Evidence** from issue WL-5 and **Confirmed by an
independent second check**.

On a site without Rovo this is the whole experience: the panel does not show the **Discuss in Rovo**
button.

---

## Part 4: Ask the Rovo agent (sites with Rovo)

17. On the draft page, open **Rovo** from the top bar.
18. In the chat, open the agent list and choose **Claim checker**.
19. Type: `Check this page against release 3.0 of the WL project`
20. Rovo shows a **Please review / Start claim check** card with the project, release and page. Click to
    confirm.

**You should see:** the agent says this page was already checked (no new check is used), then lists the
same 4 mistakes with their evidence and links, the 2 unverified sentences, and the counts.

Shortcut: in the panel from part 3, click **Discuss in Rovo**. Rovo opens with the agent and asks for the
results of the check.

---

## Part 5: Use the tools from an MCP client (sites with Rovo)

The same three tools are available to MCP-compatible AI clients. A site admin turns them on once:

21. Go to https://admin.atlassian.com
22. Click **Apps**, then **Sites**, then your site.
23. Click **Connected apps**.
24. Click the app.
25. Under **TOOLS**, "Expose tools to MCP-compatible apps" shows **Disabled**. Click **Enable tools**.

Then connect your client to:

```
https://mcp.atlassian.com/forge/8dd1fd07-e679-43ab-bd5f-1081b158a34d
```

For example, with Claude Code:

26. In a terminal, run:
    `claude mcp add --transport http lans https://mcp.atlassian.com/forge/8dd1fd07-e679-43ab-bd5f-1081b158a34d`
27. Start `claude`, type `/mcp`, choose the server, then **Authenticate**.
28. In the browser, choose your site and click **Accept**.
29. Ask: `Show the results of my last claim check on <link of the draft page>`

**You should see:** the same result as in the panel, with links to your site.

The open-source skill that teaches an AI client how to use these tools is in
`skills/launch-claim-check/SKILL.md`.

---

## If something goes wrong

- **The project list is empty:** the app is not connected to Jira on this site. Reinstall from the link and
  keep Jira selected.
- **"I could not read Jira or Confluence as you yet":** open the draft page, click **Check launch claims**
  and allow access, then try again.
- **"This site has used today's 5 claim checks":** results you already have stay available; new checks are
  possible again after midnight UTC.
- If some rows say the hourly AI budget is used up, use Re-check after the next full hour (UTC). The app's
  AI budget is shared by everyone testing it.
