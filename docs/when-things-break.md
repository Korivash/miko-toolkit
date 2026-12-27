# When things break

The rules behind the README, for the day you need to know exactly.

## The connection to a node is lost

1. The position of every player on that node is frozen. Silence is not counted as listening.
2. `nodeDisconnect` fires. This is where you may call `player.rescue()`, if you use a `NodeCover`.
3. The node reconnects with growing delays: 1.5 to 3 seconds at first, 60 at most, each with some randomness so that several processes do not knock at once. The delay starts over after 30 seconds of a stable connection.
4. Players that are still there are rebuilt in the new session with voice, song, position, volume, filters and pause.

A returning node is fragile, so step 4 begins with one player at a time and 200 ms between them. After five fast answers in a row it does two at once, later up to four. One slow or refused answer puts it back to one. A rebuild without an answer is tried two more times. A pass that takes longer than two minutes emits `restoreSlow` on the node once.

A connection can also be dead without saying so, when a router forgets it for example. The client pings every 30 seconds and hangs up when no answer comes. If your own process was frozen for a while, it gives the node one more round first: the answer may be waiting, unread.

If Lavalink answers `Session not found`, the client drops the session and reconnects instead of sending requests to a session that no longer exists.

## A song fails

| Failures in a row | What the player does                                            |
| ----------------- | --------------------------------------------------------------- |
| 1 and 2           | Starts the next song                                            |
| 3, 4, 5           | Waits 5, 15, 45 seconds. `player.resting` is true               |
| 6                 | Stops trying. `playbackBreak` fires, the queue and voice stay   |

A song that was heard for 10 seconds resets the count, and so does a person who presses play, resume or skip. A song that "finishes" in under 3 seconds counts as failed too. A node that went away does not count: that is not the fault of the song.

`retryBreakAfter(ms)` tries again without a person. Such a retry gets two songs before the next break, because the first one alone could just be a broken upload.

## Two nodes with a `NodeCover`

**Songs.** When a node reports an error, reports a stuck track or refuses a start, the song moves once to the other node. Voice, song, position, filters and volume travel in a single request. If the other node cannot read the track, it is looked up there by link, then by title and artist, with a length within 7 seconds. Errors that say the song is gone for everybody, removed or private for instance, cause no move.

**Searches.** The first node gets 3.5 seconds, or 5 for a link. After that, or at once after an error or an empty answer, the second one is asked as well.

**The bench.** The cover remembers ten minutes of successes and failures per node, separately for YouTube searches, YouTube songs and everything else. A node with at least 8 tries, more than 30 % failures and clearly more than the other node goes on the bench for that kind of work. After a minute it gets one careful try, then further ones. Three good ones in a row bring it back. If the other node gets just as bad, both are used again.

Everything is in memory, per process. One `NodeCover` can be shared by several links.

**While a song is moving**, skip, stop, another song and destroy all win over the move, and a pause is kept.

## A request gets no answer

A timeout does not say whether the node did what it was told. So the player asks what is loaded:

- **play**: if the node has the song, it counts as started. Otherwise it is an error.
- **stop**: if the node has nothing loaded, or cannot be reached at all, the queue is cleared. Otherwise it stays as it was and the call fails.
- **jump, skip through, previous**: a refused change puts the queue back exactly as it was. Songs added in the meantime stay.

Every song that is started carries a marker in its Lavalink `userData` (`__mikoPlaybackId`). Late events of an earlier song are recognized by it, also when the same song is played twice in a row. Your own `userData` is kept.

## Nobody is listening

Lavalink ends a track with the reason `cleanup` when nobody asked it for audio for a while. The next song would end the same way, so the queue does not advance. The song stays the current one, `trackHeld` fires, and `resumeHeld()` continues it.

## Voice never connects

The request to join is repeated after 10 seconds, three times. After that `playerException` fires with `op: "voiceJoinTimeout"`, and `player.connect()` starts over.
