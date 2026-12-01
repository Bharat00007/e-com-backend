/**
 * Canonical Money & Financial Calculation Utilities for The Sniff Co.
 *
 * All monetary amounts in the database, API, and core business logic are stored in
 * authoritative INTEGER RUPEES (INR).
 *
 * For external gateways (such as Razorpay) that require minor units (paise),
 * conversions must be applied strictly and explicitly at gateway boundaries.
 */

export interface Money {
  /** Whole integer rupees (e.g. 798) */
  amountInr: number;
  /** Integer paise (100 paise = 1 INR, e.g. 79800) */
  amountPaise: number;
  /** Formatted standard string: "₹798" */
  formatted: string;
  /** Formatted exact string with 2 decimal places: "₹798.00" */
  formattedExact: string;
}

/**
 * Format an integer rupee amount into Indian Rupee standard notation (e.g. ₹1,234)
 */
export function formatInr(amountInr: number, options?: { showPaise?: boolean }): string {
  const safeAmount = Number.isFinite(amountInr) ? Math.round(amountInr) : 0;
  const showPaise = options?.showPaise ?? false;

  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    minimumFractionDigits: showPaise ? 2 : 0,
    maximumFractionDigits: showPaise ? 2 : 0,
  }).format(safeAmount);
}

/**
 * Construct a Money descriptor from an integer rupee value
 */
export function toMoney(amountInr: number): Money {
  const safeInr = Number.isFinite(amountInr) ? Math.round(amountInr) : 0;
  return {
    amountInr: safeInr,
    amountPaise: safeInr * 100,
    formatted: formatInr(safeInr, { showPaise: false }),
    formattedExact: formatInr(safeInr, { showPaise: true }),
  };
}

/**
 * Convert integer rupees to integer paise for gateway integration (e.g. Razorpay)
 */
export function inrToPaise(rupees: number): number {
  if (!Number.isFinite(rupees)) return 0;
  return Math.round(rupees * 100);
}

/**
 * Convert integer paise to integer rupees (rounding to nearest rupee)
 */
export function paiseToInr(paise: number): number {
  if (!Number.isFinite(paise)) return 0;
  return Math.round(paise / 100);
}

/**
 * Validate that an amount is a non-negative integer representation of rupees
 */
export function isValidMonetaryAmount(amount: unknown): amount is number {
  return typeof amount === 'number' && Number.isInteger(amount) && amount >= 0;
}
