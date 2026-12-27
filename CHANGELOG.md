# Changelog

This project follows [semantic versioning](https://semver.org). Before 1.0, a minor version may change the API.

## Unreleased

- When a song moves to the other node and has to be searched there, the title and artist are compared too, not only the length

## 0.1.1 - 2026-12-27

- Songs from Spotify, Apple Music, Deezer and Tidal no longer take the first search hit unchecked. Title, artist and length are compared, and an added "live", "cover" or "remix" is passed over
- If YouTube Music has no match, YouTube is asked too, first by the recording code (ISRC) when there is one
- If nothing matches, the first hit still plays, but under its own name
- The tests also run on Windows

## 0.1.0 - 2026-12-27

First public version.

- `MikoLink` with players, queue, filters and search for Lavalink v4
- `NodeCover`: nodes that stand in for each other for songs and searches
- Restoring of players after a lost Lavalink session
- Waits and a break after repeated failures
- `MikoClusterPlanner` for bots with several processes
- discord.js bridge, and an interface for other libraries
