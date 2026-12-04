/**
 * dsh-groupchat — "is there a newer version published?" plus "what does DSH
 * actually have on disk?".
 *
 * Both answers come from outside the running code on purpose: DSH does not
 * hot-reload plugins, so the loaded constant is not what the user installed.
 */

import {
  ALLOWED_REDIRECT_HOSTS,
  CURRENT_VERSION,
  PACKAGE_NAME,
  REMOTE_MANIFESTS,
  UPDATE_FAIL_TTL_MS,
  UPDATE_TIMEOUT_MS,
  UPDATE_TTL_MS,
} from './constants.js'
import { compareVersions } from './util.js'

/**
 * @param {object} core - shared plugin state; reads `core.ctx` lazily.
 */
export function createUpdateChecker(core) {
  /**
   * What DSH currently has on disk for this plugin, and whether it is still
   * switched on — read live from the plugin manager rather than assumed from
   * the loaded constant.
   *
   * This exists because of two user-visible failures that both come from
   * trusting the loaded code as the source of truth:
   *
   * 1. DSH does not hot-reload plugins (its `reload()` returns immediately
   *    unless the optional `hmr` service is present, and it ships disabled), so
   *    after an update the RUNNING code is still the old one. Comparing against
   *    {@link CURRENT_VERSION} therefore kept reporting an update for a plugin
   *    the user had already reinstalled, and only a restart cleared it. The
   *    installed version on disk is the thing the user actually changed.
   * 2. Uninstalling or disabling a bundle only rewrites the profile manifest
   *    (see `selectBundle`); the fiber is NOT disposed and the route keeps
   *    answering, so a 404 never arrives and the tab sat there greyed out
   *    until a restart. The enable flag is the honest signal.
   *
   * Returns null when the manager is unavailable, in which case the caller
   * must NOT fall back to the loaded constant — see `installedVersion` in the
   * GET payload for why.
   */
  async function installedState() {
    const ctx = core.ctx
    // Read the service through ctx.reflect.get, NOT a bare property read and
    // NOT ctx.registry.get.
    //
    //  * A bare `ctx.pluginManager` THROWS ("cannot get property X without
    //    inject") for any service the plugin did not declare in its inject
    //    array — 0.4.2 did that outside every try, so EVERY /groupchat GET
    //    answered 500 and the tab sat on 读取中… forever (its error banner only
    //    renders with a selected group).
    //
    //  * `ctx.registry` is NOT the service container. cordis installs it as
    //    "Plugin registry ... map-like inspection over active plugin
    //    callbacks" (RegistryService): get() takes a plugin runtime, not a
    //    service name. Reading 'pluginManager' through it never yields the
    //    manager, so installedState() returned null on every single call and
    //    installedVersion was always null — which is what made 0.4.7 report an
    //    update for a plugin that was already up to date on disk.
    //
    //  * `ctx.reflect` IS the service store, and its get() is documented as
    //    "Read a service from the store without the inject requirement ...
    //    returns the service value, or undefined when not (yet) provided".
    //    That is exactly the soft read wanted here.
    let manager = null
    try {
      manager = ctx.reflect?.get?.('pluginManager') ?? null
    } catch (error) {
      return null
    }
    if (manager?.listBundles === undefined) return null
    let bundles = null
    try {
      bundles = await manager.listBundles()
    } catch (error) {
      return null
    }
    if (!Array.isArray(bundles)) return null
    const row = bundles.find(b => b?.name === PACKAGE_NAME)
    // Absent from the list means the dependency is gone: uninstalled.
    if (row === undefined) return { installed: false, enabled: false, version: null }
    return {
      installed: row.installed !== false,
      enabled: row.enabled === true,
      version: typeof row.version === 'string' ? row.version : null,
    }
  }

  /** Cached answer: `{latest, ok, checkedAt}`. */
  let updateCache = null
  /** In-flight guard so N concurrent GETs cause ONE network round trip. */
  let updatePending = null

  /**
   * Is a cached answer still fresh? Failures expire on their own, shorter clock.
   */
  function cacheIsFresh() {
    if (updateCache === null) return false
    const ttl = updateCache.ok === true ? UPDATE_TTL_MS : UPDATE_FAIL_TTL_MS
    return Date.now() - updateCache.checkedAt < ttl
  }

  /** One manifest fetch with a hard timeout, returning the version or null. */
  async function fetchRemoteVersion(url) {
    // DSH may run on Node 18+ (global fetch) or an older runtime; the Abort
    // signal is the only way to bound this, so a missing one means no timeout.
    const controller = typeof AbortController === 'function' ? new AbortController() : null
    const timer = controller === null ? null : setTimeout(() => controller.abort(), UPDATE_TIMEOUT_MS)
    try {
      const response = await fetch(url, {
        cache: 'no-store',
        // MUST be follow: the raw doors answer 302, and reading the redirect
        // body would look exactly like an empty manifest — a silent "no
        // update" that never surfaces anywhere.
        redirect: 'follow',
        ...(controller === null ? {} : { signal: controller.signal }),
      })
      if (!response.ok) return null
      // Verify where we actually landed. A real fetch always reports a
      // `response.url`; an empty one means the answer cannot be attributed, and
      // "cannot be attributed" must read as failure — accepting it would let
      // any body through unchecked, which is the one thing this guard is for.
      let landed = null
      try {
        landed = new URL(response.url).host
      } catch (error) {
        core.safeWarn('groupchat: update check got a response with no usable URL; ignored')
        return null
      }
      if (!ALLOWED_REDIRECT_HOSTS.has(landed)) {
        core.safeWarn(`groupchat: update check landed on ${landed}, which is not a known raw host; ignored`)
        return null
      }
      const manifest = await response.json()
      const version = manifest?.version
      return typeof version === 'string' && version !== '' ? version : null
    } finally {
      if (timer !== null) clearTimeout(timer)
    }
  }

  /**
   * Latest published version, or null when unknown. NEVER throws and never
   * blocks for long: the tab's 5s poll renders the same layout with or without
   * this answer, so a network failure is a missing badge, not a broken tab.
   */
  async function checkForUpdate() {
    if (cacheIsFresh()) return updateCache.latest
    if (updatePending !== null) return updatePending
    updatePending = (async () => {
      let latest = null
      for (const url of REMOTE_MANIFESTS) {
        try {
          latest = await fetchRemoteVersion(url)
        } catch (error) {
          latest = null // timeout / DNS / offline — try the next mirror
        }
        if (latest !== null) break
      }
      if (latest === null) {
        // Remember the failure too, else every poll retries the dead network
        // and the tab pays the timeout forever.
        updateCache = { latest: null, ok: false, checkedAt: Date.now() }
        return null
      }
      updateCache = { latest, ok: true, checkedAt: Date.now() }
      if (compareVersions(latest, CURRENT_VERSION) > 0) {
        core.ctx.logger?.info?.(`groupchat: update available ${CURRENT_VERSION} -> ${latest}`)
      }
      return latest
    })()
    try {
      return await updatePending
    } finally {
      updatePending = null
    }
  }

  return { installedState, checkForUpdate }
}
