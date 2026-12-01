/**
 * backend/src/services/payments.js — the ONE seam between bookings and money.
 *
 * PRD §14: there is no payment gateway. Paid sessions are simulated: a mock
 * charge is marked PAID at once, and refunds are simulated too (§15). Every
 * booking code path goes through charge() / refund() below, so swapping in
 * Razorpay later changes this file and nothing else: the booking code already
 * treats a payment as "something that returns a status".
 *
 * These functions decide WHAT the payment/refund rows say; the booking
 * repository writes them inside the booking's own transaction, so a booking
 * can never exist with a half-written payment.
 */

/** Payment method this build can produce; the DB CHECK allows only this. */
export const PAYMENT_METHOD = 'MOCK';

/**
 * Charge for a booking. Mock: always succeeds immediately.
 * A real gateway would return PENDING here and confirm via webhook.
 */
export function charge({ amount, nowIso }) {
  // Free sessions still get a PAID row of 0, so every booking has exactly
  // one payment record and the UI never branches on "missing payment".
  return { status: 'PAID', method: PAYMENT_METHOD, paidAt: nowIso, amount };
}

/**
 * Refund part or all of a payment. Mock: completes immediately.
 * Returns the refund row's status plus the payment's new status.
 */
export function refund({ paymentAmount, alreadyRefunded, refundAmount, nowIso, pending = false }) {
  // Never refund more than was paid, even if a caller's maths is off.
  const total = Math.min(paymentAmount, alreadyRefunded + refundAmount);
  // Full refund vs partial decides the payment's resulting status.
  const paymentStatus = total >= paymentAmount ? 'REFUNDED' : 'PARTIALLY_REFUNDED';
  // `pending`: recorded but NOT settled — used for claims the server cannot
  // verify yet (a no-show report). The repositories leave the payment
  // untouched for a PENDING refund; settling it is a later, verified step.
  if (pending) return { refundStatus: 'PENDING', processedAt: null, paymentStatus, refundedAmount: total };
  // Mock refunds settle instantly; a gateway would answer PENDING.
  return { refundStatus: 'COMPLETED', processedAt: nowIso, paymentStatus, refundedAmount: total };
}
