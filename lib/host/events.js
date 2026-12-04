/**
 * dsh-groupchat — the server-sent events stream behind `/groupchat?events=1`.
 *
 * The tab used to learn about a rename made elsewhere (in DSH's own sidebar)
 * only on its next 5s poll, so the two names visibly disagreed for up to five
 * seconds. This stream closes that gap: the host pushes a `changed` frame the
 * moment anything it cares about moves, and the tab refetches at once. The
 * 5s poll stays as the fallback for a dropped connection.
 */

export function createEvents(core) {
  /**
   * Live subscribers. Each entry is the raw `res`, because DSH's webserver
   * hands route handlers direct response ownership and skips gzip for
   * `text/event-stream` — it is built for exactly this.
   */
  const subscribers = new Set()

  /** Push one event to every open stream, dropping any that has gone away. */
  function broadcast(event, detail) {
    if (subscribers.size === 0) return
    const frame = `event: ${event}\ndata: ${JSON.stringify(detail ?? {})}\n\n`
    for (const res of [...subscribers]) {
      try {
        res.write(frame)
      } catch (error) {
        // A closed socket throws on write; stop tracking it and let the tab
        // fall back to polling.
        subscribers.delete(res)
      }
    }
  }

  /** Open an event stream and keep it open until the client goes away. */
  function openEventStream(req, res) {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
    })
    // An initial frame flushes headers immediately, so the browser fires
    // `open` without waiting for the first real change.
    res.write(': connected\n\n')
    subscribers.add(res)
    const drop = () => { subscribers.delete(res) }
    req.on('close', drop)
    req.on('error', drop)
    res.on('close', drop)
  }

  /**
   * Watch for disconnect without depending on the request stream: the tab
   * closing its EventSource shows up here first, and a stale entry would make
   * every later broadcast write into a dead socket.
   */
  const sweep = setInterval(() => {
    for (const res of [...subscribers]) {
      if (res.writableEnded === true || res.destroyed === true) subscribers.delete(res)
    }
  }, 30_000)
  sweep.unref?.()
  core.ctx.effect(() => () => {
    clearInterval(sweep)
    for (const res of [...subscribers]) {
      try { res.end() } catch (error) { /* already gone */ }
    }
    subscribers.clear()
  }, 'groupchat.events')

  return { broadcast, openEventStream, subscribers }
}
