/**
 * The verifiable build of tab_bureau, from docs/deployments/verifiable-build.json at build time:
 * the module `cargo concordium verify-build` reproduces from the published source archive. The
 * verify page compares the module the bureau runs (from the indexer) with it.
 */
import record from '../../../../docs/deployments/verifiable-build.json' with { type: 'json' };

export const VERIFIABLE_BUILD: { readonly moduleRef: string; readonly builtAt: string; readonly image: string } = {
  moduleRef: record.module.moduleRef,
  builtAt: record.builtAt,
  image: record.image.reference,
};
