/**
 * dsh-groupchat — the web tab's "new member model" pick, and the catalog it
 * is validated against.
 *
 * The pick is the exact model (and reasoning effort) a later `@创建成员`
 * builds its member with; null means "follow the deployment default".
 * `sessionController` is only a dependency of the PICKER being possible — a
 * host without it must still load and run the chat, so every read is soft.
 */

export function createModelPicker(core) {
  /** The web tab's pick. null = follow the deployment default. */
  let preferredModel = null
  /** Cached catalog; it does not move within a boot once it has answers. */
  let modelCatalog = null
  /** The "no sessionController" warning is worth saying once, not per poll. */
  let warnedMissing = false

  /**
   * The very catalog DSH's own model selector consumes
   * (`ctx.sessionController.modelCatalog()`): provider groups with display
   * names, per-model reasoning metadata, and per-provider failures. Passing it
   * through untouched is what makes the tab's picker agree with the host's.
   * Only a NON-EMPTY result is cached — a failed/empty load must not disable
   * the picker for the rest of the boot.
   */
  async function getModelCatalog() {
    if (modelCatalog !== null) return modelCatalog
    const ctx = core.ctx
    let controller = null
    try {
      controller = ctx.sessionController ?? null
    } catch (error) {
      // A required-service getter THROWS once the fiber is inactive; a picker
      // is not worth failing a poll over.
      controller = null
    }
    if (controller?.modelCatalog === undefined) {
      if (!warnedMissing) {
        warnedMissing = true
        core.safeWarn('groupchat: no sessionController; the new-member model picker stays hidden')
      }
      return null
    }
    let catalog = null
    try {
      catalog = await controller.modelCatalog()
    } catch (error) {
      core.safeWarn('groupchat: model catalog load failed', error)
      return null
    }
    if ((catalog?.groups?.length ?? 0) > 0) modelCatalog = catalog
    return catalog
  }

  /** The catalog entry behind a `{provider, model}` pair, or undefined. */
  function findCatalogEntry(catalog, provider, model) {
    const group = catalog?.groups?.find(g => g.id === provider)
    const entry = group?.models?.find(m => m.id === model)
    return entry === undefined ? undefined : { group, entry }
  }

  /** What a new member is built with; null = the deployment default. */
  function preferred() {
    return preferredModel
  }

  /**
   * Set (or clear) the pick. An empty model clears it. Returns
   * `{ ok, newMemberModel, error }` so the route can answer without repeating
   * the catalog lookup.
   */
  async function choose(provider, model, reasoningEffort) {
    if (model === '') {
      preferredModel = null
      return { ok: true, newMemberModel: null }
    }
    const found = findCatalogEntry(await getModelCatalog(), provider, model)
    if (found === undefined) return { ok: false, error: 'unknown-model' }
    preferredModel = {
      provider,
      model,
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    }
    return { ok: true, newMemberModel: preferredModel }
  }

  /** The pick's display name, for the system line a creation posts. */
  function labelOf(selection) {
    if (selection === null) return null
    const found = findCatalogEntry(modelCatalog, selection.provider, selection.model)
    return found?.entry?.name ?? selection.model
  }

  return { getModelCatalog, findCatalogEntry, preferred, choose, labelOf }
}
