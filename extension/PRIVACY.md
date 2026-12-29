# sync-lis — privacy policy

sync-lis lets a group watch or listen to the same thing together. Each person
plays their own copy of a page (YouTube, Netflix, Spotify, or another site with
a video or audio player), and a small server, the relay, keeps everyone at the
same second.

The short version: there is no account. While you are in a room, the relay gets
what is on, where you are in it, your chosen name and your chat, and shares them
with the room. It deletes the room soon after everyone has left. Your video,
your screen and your voice never go through it.

## Who runs the relay

The extension uses a relay run by the developer of sync-lis on Cloudflare
Workers, a hosting service. Anyone can also run a relay of their own. If you
join a room on someone else's relay, your room's data goes to them, and this
page cannot speak for what they do with it.

## What a room sends to the relay

Only a tab in which you start or join a room sends anything:

- the name and emoji you picked;
- the link and title of the page playing in that tab, and any links you add to
  the queue. If you open another page with a player in that tab, the room gets
  that page's link and title too. On most sites the link is the full address of
  the page;
- play, pause, jumps and speed, your position in the video (every two seconds),
  and whether your player is loading;
- whether that tab is in front, whether you are typing, whether you are ready,
  and whether your voice is on;
- your chat, reactions, sounds and hidden messages;
- when voice is on, the technical details two browsers need to connect to each
  other, which include your IP address.

**Everyone in the room can see the name, page, position and chat.** So can
anyone who gets the room's link or its 5-letter code: they can join, and they
see the last messages when they do. The page behind the link shows the host's
name and what is playing before joining.

## What the relay keeps, and for how long

- **The room.** Its code, the members' names and emoji, whether each is ready,
  away or on voice, what is playing and where, the queue, and the last 80 chat
  messages and "who did what" lines. This is written to disk in the relay's
  database at Cloudflare, so a room survives a restart. Reactions, sounds,
  hidden messages, typing and voice connection details are passed on and not
  kept.
- **When it is deleted.** Ten minutes after the last person leaves, so that a
  dropped connection or a late friend can still get in. If the last connection
  vanishes without closing, it can take about half an hour.
- **Recovery copies.** Cloudflare lets the owner of such a database restore it
  to any point in the past 30 days. That is part of the service, and it means a
  deleted room could be recovered by the developer for up to 30 days.
- **Your IP address.** The relay uses it to limit how many rooms one address can
  open. It holds it in memory only, for about twenty minutes at most after you
  open a room, and does not write it to its database or its logs.

## What is logged

The relay writes one line when a room is opened, joined, left, emptied or
deleted, when a code is not found, and when an address opens too many rooms.
Each line has the time and, for some, the number of people in the room and how
the connection closed. It has no room code, name, link, title, chat or IP
address.

If something in the relay breaks, Cloudflare records the error, and may record
technical details of the request that failed with it. Log lines and errors are
kept for up to 7 days.

A public page on the relay shows how many people and rooms are connected right
now, as two numbers.

Cloudflare carries every connection to the relay, so it sees your IP address, as
any hosting service does. Its own policy covers that:
https://www.cloudflare.com/privacypolicy/

## Voice

- The microphone opens only when you turn Voice on. Turning Voice off closes it,
  and so does leaving the room.
- Your voice goes straight from your browser to the others' and never through
  the relay. sync-lis does not record it.
- Because the connection is direct, the people you talk to can find out your IP
  address. To set it up, your browser also asks a Google server
  (stun.l.google.com) what your public address is, so Google sees it too.

## What stays on your device

The name and emoji you pick in the popup are kept in the extension's storage, to
save you typing them again. While you are in a room, the extension also keeps the
room's code, the relay's address, your name and which page is playing, so it can
rejoin if the connection drops. Chrome clears that part when it closes.

## Why it needs each permission

| Permission | Why sync-lis needs it |
|---|---|
| Access to all sites, and `scripting` | A room can be started on any site that plays video or audio. The script that controls the player goes only into a tab where you start or join a room. |
| The room-link script on `/r/` pages | Runs on any page whose address contains `/r/`, which is what a room link looks like. It checks whether the page really is a room link. If it is, it joins the room; if not, it does nothing. When you install sync-lis, it also checks `/r/` pages you already have open. |
| `tabs` | To find the tab you are in, to take a joining tab to the page the room is on, and to notice a room link when a page finishes loading. That last check looks at the address of each page you load, on your device. The address is not kept or sent anywhere. |
| `storage` | The things listed under "What stays on your device". |
| `offscreen` and the microphone | Voice chat. |

## Feedback you choose to give

- **Report link in the popup:** opens a one-tap page on the relay with six
  topics (for example "My friend couldn't join"). Tapping one records that
  topic, the extension version and the time. If you want to write details, the
  page links to GitHub, where you choose what to post.
- **When you remove the extension:** Chrome opens one page on the relay asking
  why, with five buttons. Tapping one records that reason (for example "My
  friend couldn't join") and the time. You can close the page without answering.

These go to the relay's log, so they too are kept for up to 7 days there. The
developer may note down the totals.

## What sync-lis does not do

- It does not follow you outside the tab your room is in.
- It does not read your browsing history, passwords or payment details.
- It has no ads, and your data is not sold or given to advertisers or data
  brokers.
- Your data is not used to train any model.

## Contact

Questions: reach the developer via the contact link on the Chrome Web Store
listing this policy is attached to.
