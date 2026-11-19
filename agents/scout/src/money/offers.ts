/**
 * A seller's 402 offer as Scout reads it: both accepts, `batch-settlement` (a ccd-tab/v1 tab) and
 * `exact` (a one-off CCD transfer), parsed strictly with @opentab/client's wire parsers. A seller's
 * header is untrusted; anything malformed yields an offer with an `error` and no accepts.
 */
import { CCD_ASSET, ClientError, exactOffer, PAYMENT_REQUIRED_HEADER, parsePaymentRequired } from '@opentab/client';

/** The `batch-settlement` accept: pay calls with vouchers on a tab. */
export interface TabAccept {
  readonly payTo: string;
  readonly sellerToken: bigint;
  readonly bureau: { readonly index: bigint; readonly subindex: bigint };
  readonly termsUrl: string;
  /** The most one call may charge, microCCD. */
  readonly maxPricePerCall: bigint;
}

/** The `exact` accept in CCD: one sponsored transfer per call. */
export interface ExactAccept {
  readonly payTo: string;
  /** microCCD per call. */
  readonly amount: bigint;
  readonly feePayer: string | null;
}

/** What one unpaid request to a seller's priced route told Scout. */
export interface SellerOffer {
  readonly sellerId: string;
  /** HTTP status of the unpaid probe (402 when the route is priced). */
  readonly status: number;
  /** Scheme names the 402 lists, in order. */
  readonly schemes: readonly string[];
  readonly tab: TabAccept | null;
  readonly exact: ExactAccept | null;
  /** Why no accept could be read, when none could. */
  readonly error: string | null;
}

/** The `PAYMENT-REQUIRED` header of an unpaid probe, read into a {@link SellerOffer}. */
export function readOffer(sellerId: string, status: number, header: string | null, network: string): SellerOffer {
  const none = (error: string): SellerOffer => ({ sellerId, status, schemes: [], tab: null, exact: null, error });
  if (status !== 402) return none(`the probe answered ${status}, not 402`);
  if (header === null) return none(`the 402 carries no ${PAYMENT_REQUIRED_HEADER}`);
  let schemes: string[];
  let tab: TabAccept | null = null;
  let exact: ExactAccept | null = null;
  try {
    const parsed = parsePaymentRequired(header);
    schemes = parsed.schemes;
    const b = parsed.batch;
    if (b !== null && b.network === network) {
      tab = { payTo: b.payTo, sellerToken: b.sellerToken, bureau: b.bureau, termsUrl: b.termsUrl, maxPricePerCall: b.maxPricePerCall };
    }
    const ex = exactOffer(header, network);
    const ccd = ex?.accepts.find((a) => a.asset === CCD_ASSET && /^(0|[1-9][0-9]{0,19})$/.test(a.amount));
    if (ccd !== undefined) {
      const feePayer = ccd.extra['feePayer'];
      exact = { payTo: ccd.payTo, amount: BigInt(ccd.amount), feePayer: typeof feePayer === 'string' ? feePayer : null };
    }
  } catch (e) {
    return none(e instanceof ClientError ? `malformed 402: ${e.code}` : 'malformed 402');
  }
  return { sellerId, status, schemes, tab, exact, error: tab === null && exact === null ? 'no tab or CCD exact accept on this network' : null };
}

/** A compact, model-facing view of an offer (amounts as decimal strings). */
export function describeOffer(offer: SellerOffer): Record<string, unknown> {
  return {
    status: offer.status,
    schemes: offer.schemes,
    tab: offer.tab === null ? null : { maxPricePerCallMicroCcd: offer.tab.maxPricePerCall.toString(), payTo: offer.tab.payTo, sellerToken: offer.tab.sellerToken.toString() },
    exact: offer.exact === null ? null : { amountMicroCcd: offer.exact.amount.toString(), payTo: offer.exact.payTo },
    error: offer.error,
  };
}
