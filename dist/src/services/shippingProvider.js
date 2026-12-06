"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.isShiprocketConfigured = isShiprocketConfigured;
exports.validateIndianPincode = validateIndianPincode;
exports.checkPincodeServiceability = checkPincodeServiceability;
exports.buildCarrierTrackingUrl = buildCarrierTrackingUrl;
const env_1 = require("../config/env");
const ekartService_1 = require("./ekartService");
function isShiprocketConfigured() {
    return Boolean(env_1.env.SHIPPING_PROVIDER === 'shiprocket' &&
        env_1.env.SHIPROCKET_EMAIL &&
        env_1.env.SHIPROCKET_PASSWORD &&
        !env_1.env.SHIPROCKET_PASSWORD.includes('replace_with'));
}
function validateIndianPincode(pincode) {
    return /^[1-9][0-9]{5}$/.test(pincode);
}
async function checkPincodeServiceability(pincode) {
    if (!validateIndianPincode(pincode)) {
        return {
            pincode,
            serviceable: false,
            codAvailable: false,
            estimatedDays: 'N/A',
            provider: 'indian-postal-validator',
            configuredWithLiveCarrier: (0, ekartService_1.isEkartConfigured)(),
        };
    }
    if ((0, ekartService_1.isEkartConfigured)()) {
        try {
            const ekartRes = await (0, ekartService_1.checkEkartPincodeServiceability)(pincode);
            const details = ekartRes.details;
            const serviceable = Boolean(ekartRes.status && details?.forward_drop !== false);
            const metroPrefixes = ['11', '40', '41', '56', '60', '50', '70', '38'];
            const isMetro = metroPrefixes.some((p) => pincode.startsWith(p));
            return {
                pincode,
                serviceable,
                codAvailable: serviceable && Boolean(details?.cod),
                maxCodAmount: details?.max_cod_amount,
                city: details?.city,
                state: details?.state,
                estimatedDays: serviceable ? (isMetro ? '2–3 business days' : '3–6 business days') : 'Not serviceable',
                provider: 'ekart',
                configuredWithLiveCarrier: true,
            };
        }
        catch {
            // Fallback to postal zone validation if Ekart serviceability API is temporarily unreachable
        }
    }
    const metroPrefixes = ['11', '40', '41', '56', '60', '50', '70', '38'];
    const isMetro = metroPrefixes.some((p) => pincode.startsWith(p));
    return {
        pincode,
        serviceable: true,
        codAvailable: true,
        estimatedDays: isMetro ? '1–2 business days' : '3–5 business days',
        provider: (0, ekartService_1.isEkartConfigured)() ? 'ekart-fallback' : 'modular-india-zone',
        configuredWithLiveCarrier: (0, ekartService_1.isEkartConfigured)(),
    };
}
function buildCarrierTrackingUrl(carrier, trackingNumber) {
    if (!trackingNumber)
        return null;
    const c = (carrier || '').toLowerCase().trim();
    const num = encodeURIComponent(trackingNumber.trim());
    if (!num)
        return null;
    if (!c || c.includes('ekart')) {
        return (0, ekartService_1.buildEkartTrackingUrl)(trackingNumber);
    }
    if (c.includes('delhivery')) {
        return `https://www.delhivery.com/track/package/${num}`;
    }
    if (c.includes('blue dart') || c.includes('bluedart')) {
        return `https://www.bluedart.com/tracking?numbers=${num}`;
    }
    if (c.includes('dtdc')) {
        return `https://www.dtdc.in/tracking/tracking_results.asp?trkType=awb&strCnno=${num}`;
    }
    if (c.includes('shiprocket')) {
        return `https://shiprocket.co/tracking/${num}`;
    }
    if (c.includes('speed post') || c.includes('india post')) {
        return `https://www.indiapost.gov.in/_layouts/15/dpt.cept.trackconsignment/trackconsignment.aspx?consCode=${num}`;
    }
    return null;
}
