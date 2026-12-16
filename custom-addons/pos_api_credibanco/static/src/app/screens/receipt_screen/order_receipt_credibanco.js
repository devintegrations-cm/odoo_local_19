import { patch } from "@web/core/utils/patch";
import { _t } from "@web/core/l10n/translation";
import { OrderReceipt } from "@point_of_sale/app/screens/receipt_screen/receipt/order_receipt";
import {
    ANSWER,
    readJson,
    withoutCardData,
} from "@pos_api_credibanco/app/utils/payment/credibanco_protocol";

const clean = (value) => String(value ?? "").trim();

/** Fecha 46 (AAMMDD) como DD/MM/AA; cualquier otro formato, tal como llega. */
function formatDate(raw) {
    const text = clean(raw);
    return /^\d{6}$/.test(text) ? `${text.slice(4, 6)}/${text.slice(2, 4)}/${text.slice(0, 2)}` : text;
}

/** Hora 47 (HHMM) como HH:MM. */
function formatTime(raw) {
    const text = clean(raw);
    return /^\d{4}$/.test(text) ? `${text.slice(0, 2)}:${text.slice(2)}` : text;
}

/**
 * Título del pago en el recibo: el medio de pago como lo entiende el cliente
 * (checklist IMP318-FT007, módulo 3: «tarjeta» y tipo de cuenta), en lugar
 * del nombre interno del método.
 */
function paymentTitle(franchise, accountType) {
    if (franchise.toUpperCase() === "BRE-B") {
        return _t("Transferencia BRE-B");
    }
    if (accountType === "CR") {
        return _t("Tarjeta crédito");
    }
    if (accountType === "DB") {
        return _t("Tarjeta débito");
    }
    return _t("Pago con tarjeta");
}

/**
 * Pago Credibanco en el recibo: título y, si el punto de venta lo pide, el
 * detalle del voucher debajo de la línea. Solo lo que sirve para un reclamo:
 * franquicia, últimos 4, aprobación, recibo, RRN, fecha y, en crédito, las
 * cuotas. Sin código ni dirección del comercio, terminal ni IVA (el IVA ya
 * está en la factura).
 *
 * Sale de la respuesta guardada en la línea, así que también sirve al
 * reimprimir. Sin respuesta (pago anterior o manual) devuelve null y la
 * línea queda como en el núcleo.
 */
export function credibancoVoucher(line, { showDetails = true } = {}) {
    if (line?.payment_method_id?.use_payment_terminal !== "credibanco") {
        return null;
    }
    const values = withoutCardData(readJson(line.credibanco_response));
    // Aprobada por el datáfono («00»), o conciliada a mano: la conciliación
    // guiada guarda autorización, recibo y total sin código de respuesta.
    const code = clean(values?.[ANSWER.CODE]);
    if (!values || !(code === "00" || (!code && clean(values[ANSWER.AUTHORIZATION_CODE])))) {
        return null;
    }
    const franchise = clean(values[ANSWER.FRANCHISE]);
    const accountType = clean(values[ANSWER.ACCOUNT_TYPE]).toUpperCase();
    const anulation = Boolean(line.credibanco_anulation_of);
    const title = anulation
        ? _t("Anulación %s", paymentTitle(franchise, accountType).toString().toLowerCase())
        : paymentTitle(franchise, accountType);
    if (!showDetails) {
        return { title: String(title), details: null };
    }
    const last4 = clean(values[ANSWER.LAST_DIGITS]);
    const when = [formatDate(values[ANSWER.DATE]), formatTime(values[ANSWER.TIME])]
        .filter(Boolean)
        .join(" ");
    const installments = clean(values[ANSWER.INSTALLMENTS]);
    const pairs = [
        [_t("Aprob."), clean(values[ANSWER.AUTHORIZATION_CODE])],
        [_t("Recibo"), clean(values[ANSWER.REFERENCE])],
        [_t("RRN"), clean(values[ANSWER.RRN])],
        [_t("Fecha"), when],
        // Las cuotas solo existen en crédito: «00» en débito confunde.
        [_t("Cuotas"), accountType === "CR" && Number(installments) > 0 ? installments : ""],
    ]
        .filter(([, value]) => value)
        .map(([label, value]) => [String(label), value]);
    return {
        title: String(title),
        details: {
            franchise,
            last4: last4 ? `**** ${last4}` : "",
            pairs,
        },
    };
}

patch(OrderReceipt.prototype, {
    credibancoVoucher(line) {
        return credibancoVoucher(line, {
            showDetails: this.order.config?.credibanco_receipt_voucher !== false,
        });
    },
});
