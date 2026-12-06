"use strict";
/**
 * Canonical Money & Financial Calculation Utilities for The Sniff Co.
 *
 * All monetary amounts in the database, API, and core business logic are stored in
 * authoritative INTEGER RUPEES (INR).
 *
 * For external gateways (such as Razorpay) that require minor units (paise),
 * conversions must be applied strictly and explicitly at gateway boundaries.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.formatInr = formatInr;
exports.toMoney = toMoney;
exports.inrToPaise = inrToPaise;
exports.paiseToInr = paiseToInr;
exports.isValidMonetaryAmount = isValidMonetaryAmount;
/**
 * Format an integer rupee amount into Indian Rupee standard notation (e.g. ₹1,234)
 */
function formatInr(amountInr, options) {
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
function toMoney(amountInr) {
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
function inrToPaise(rupees) {
    if (!Number.isFinite(rupees))
        return 0;
    return Math.round(rupees * 100);
}
/**
 * Convert integer paise to integer rupees (rounding to nearest rupee)
 */
function paiseToInr(paise) {
    if (!Number.isFinite(paise))
        return 0;
    return Math.round(paise / 100);
}
/**
 * Validate that an amount is a non-negative integer representation of rupees
 */
function isValidMonetaryAmount(amount) {
    return typeof amount === 'number' && Number.isInteger(amount) && amount >= 0;
}
