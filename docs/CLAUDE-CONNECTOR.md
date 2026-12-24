# Use your notes from Claude chat

This lets Claude (web and iPhone) search, read, create and add to your BetterNotes notes. It's optional and off until
you set it up. Claude can't delete, overwrite or rename notes, and it doesn't see notes in the trash.

```
Claude's servers ──HTTPS──▶ betternotes-claude.<tailnet>.ts.net   (Tailscale Funnel, container "claude-tunnel")
                                   └─▶ port 8090 inside Docker: the connector and its login, nothing else

Your devices ──Tailscale──▶ pi.<tailnet>.ts.net  (BetterNotes) and :8443 (dashboard): private, unchanged
```

The connector gets a Tailscale name of its own because Claude only connects to the standard HTTPS port, and on the Pi's own
name that port belongs to your private BetterNotes. Nothing changes on your router.

**What to know first**
- Notes that Claude reads become part of that chat, so they're sent to Anthropic like anything you type there.
- The connector's address can be found by strangers. What protects it is the login, so use a long, unique password.
- Tailscale Funnel is free, but Tailscale still calls it a beta.

## 1. Back up, and check for space

```bash
cd ~/BetterNotes
./scripts/backup.sh          # should end with "Saved backups/betternotes-..."
df -h /                      # "Use%" should be below about 90%
```

If the card is fuller than that, free some space: `docker image prune -f && docker builder prune -f`, then `sudo apt clean`.

## 2. Allow Funnel in Tailscale

In the [Tailscale admin console](https://login.tailscale.com/admin):

1. **DNS:** **MagicDNS** and **HTTPS Certificates** should already be on. Note your tailnet name, like `tail1234.ts.net`.
2. **Access controls:** expand **Funnel** and select **Add Funnel to policy**. This only permits Funnel. Nothing is public yet.
3. **Settings → Keys → Generate auth key:** leave **Reusable** and **Ephemeral** off, then copy the key (`tskey-auth-...`).

## 3. Update and configure BetterNotes

```bash
cd ~/BetterNotes
git pull
openssl rand -hex 16         # your connector password: save it in your password manager
nano .env
```

Add these lines, with your own tailnet name:

```ini
MCP_PUBLIC_URL=https://betternotes-claude.<tailnet>.ts.net
MCP_PASSWORD=<the password from openssl>
MCP_APP_URL=https://pi.<tailnet>.ts.net
TS_AUTHKEY=<the tskey-auth-... key>
```

`MCP_APP_URL` is the address you open BetterNotes at (`tailscale serve status` shows it).

Then find the `COMPOSE_PROFILES` line. With Pi-hole, make it `COMPOSE_PROFILES=pihole,claude`. Without Pi-hole, add
`COMPOSE_PROFILES=claude`. There must be only one such line.

## 4. Start it

```bash
docker compose up -d --build
docker compose logs betternotes | grep "Claude connector"
```

You should see `Claude connector: on, https://betternotes-claude...`. If it says `off`, it also says why.

Now, in the Tailscale admin console under **Machines**:

1. Open **betternotes-claude** and check its name. If it's `betternotes-claude-1`, an old machine still has the name: remove
   the old one, rename this one, and run `docker compose restart claude-tunnel`.
2. In its **⋯** menu, choose **Disable key expiry**. Otherwise the connector stops working after a few months.

Then remove the `TS_AUTHKEY` line from `.env`. It was only needed once.

## 5. Check what the internet can see

Do this on your phone or laptop **with Tailscale turned off**. A new address can take up to 10 minutes to work.

```bash
curl -i https://betternotes-claude.<tailnet>.ts.net/mcp          # 401: it's there, and asks for a login
curl -i https://betternotes-claude.<tailnet>.ts.net/api/health   # 404: the app isn't there
curl -m 10 https://pi.<tailnet>.ts.net/api/health                # fails: BetterNotes is private
curl -m 10 https://pi.<tailnet>.ts.net:8443/                     # fails: the dashboard is private
```

On a phone, open the addresses in Safari instead. If one of the last two **does** load, run
`docker compose stop claude-tunnel`, then `sudo tailscale funnel status` on the Pi to see what is public.

## 6. Add it in Claude

On a computer, at [claude.ai](https://claude.ai). A connector can't be added in the iPhone app, but works there afterwards.

1. Go to **Settings → Connectors**, then **Add → Add custom connector**.
2. Enter `https://betternotes-claude.<tailnet>.ts.net/mcp` and continue.
3. For the sign-in method choose **Your own OAuth client**. Client ID: `betternotes-claude`. Leave the secret empty.
4. Add it, then **Connect**. On the BetterNotes page, enter the connector password and tap **Allow**.

You stay signed in as long as Claude uses the connector at least once every 30 days, for up to a year.

## 7. Try it

In a new chat with the connector on:

1. "Create a BetterNotes note called Connector test with a checklist: milk, bread." Claude asks before it uses a tool.
2. Open BetterNotes. The note arrives with the next sync (within about 30 seconds), and you can tick the items.
3. "Add eggs to that note." The item joins the same list.
4. "Search my notes for milk," then "Show my five most recent notes."
5. Repeat one of these in the Claude app on your iPhone.

Delete the test note in BetterNotes yourself; Claude can't.

## Shut off access

**Right now** (takes a second, and stays off after a reboot):

```bash
cd ~/BetterNotes && docker compose stop claude-tunnel
```

No SSH at hand? In the Tailscale admin console, open **Machines → betternotes-claude → ⋯ → Remove**. That works from any
browser. To use the connector again you then need a new auth key (steps 2.3 to 4).

`docker compose up -d` and `docker compose restart` start the tunnel again. **To keep it off,** also take `claude` out of
`COMPOSE_PROFILES` and put a `#` before `MCP_PASSWORD` and `MCP_PUBLIC_URL` in `.env`, then run `docker compose up -d`.

**Turn it back on after a stop:** `docker compose start claude-tunnel`.

**Sign Claude out but keep the connector:** change `MCP_PASSWORD` in `.env` and run `docker compose up -d`. Every earlier
sign-in stops working. In Claude, remove the connector under **Settings → Connectors**, or connect again with the new password.

## Good to know

- **Markdown:** BetterNotes stores formatted text, so Markdown is converted both ways. Headings, lists, checkboxes, tables,
  links, quotes and code survive, but the exact characters can differ (`*` bullets come back as `-`).
  HTML in Markdown is kept as plain text, and pictures from the web become links.
- **Limits:** 100,000 characters per create or append, 500,000 per note that is added to, 30 changes and 120 requests a minute.
  Five wrong passwords block that visitor for 15 minutes.
- **Log:** `docker compose logs betternotes | grep Connector` shows which tool ran, when, and whether it worked. Never titles,
  searches or text.
- **Links** to notes open only on devices that can reach your BetterNotes, so with Tailscale on.
- **Two edits at once:** if Claude adds to a note at the very moment a device syncs its own edit of it, one of the two can be
  lost. The same can happen between two devices.
- **Restarts:** the connector and tunnel start with the Pi and restart after a crash. Claude stays signed in.
- **Backups** include Claude's sign-in only in a form that can't be used to sign in. The password is in `.env`, which backups leave out.

## If it doesn't work

| Problem | Fix |
|---|---|
| The log says `Claude connector: off` | It also says which setting is wrong. Fix it in `.env`, then `docker compose up -d`. |
| `claude-tunnel` isn't in `docker compose ps` | `COMPOSE_PROFILES` must include `claude`, in one line without `#`. |
| `docker compose logs claude-tunnel` says the key is invalid or asks you to log in | The auth key was used before or has expired. Make a new one (step 2.3), set `TS_AUTHKEY`, run `docker compose up -d`. |
| The address doesn't open from outside | Wait 10 minutes. Then check that Funnel is in the policy (step 2.2) and that the machine's name matches `MCP_PUBLIC_URL`. |
| It answers `wrong_host` | `MCP_PUBLIC_URL` differs from the address you opened. |
| Claude says it can't connect | The address in Claude must end in `/mcp`, without a port. The client ID must be exactly `betternotes-claude`. |
| "This sign-in has expired" | The page was open for over 10 minutes, or in another browser. Connect again from Claude. |
| "Too many wrong passwords" | Wait 15 minutes. |
| Claude asks you to sign in again | Normal after 30 days without use, a year, or a changed password. |
