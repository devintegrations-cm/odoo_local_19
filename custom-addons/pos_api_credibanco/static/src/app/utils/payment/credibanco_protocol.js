/** @odoo-module */

/**
 * Credibanco wire protocol: packet building and answer parsing.
 *
 * Deliberately free of any Odoo/OWL dependency. It is the part that has to be
 * byte-exact against the terminal, so keeping it apart from the payment
 * interface makes it readable, and unit-testable without a device.
 */

// RECOVER es la función 00 (recuperación de la última transacción). Solo se
// usa con «Recuperación automática» encendida en el datáfono: hoy el DX4000 la
// responde 03 sin datos por TCP/IP, y un resultado incierto se resuelve con la
// conciliación guiada contra F1 Consulta (MOD-3).
export const TRANSACTION = {
    SALE: 1,
    CANCEL: 2,
    RECOVER: 3,
};

export const CODE_APPROVED = "00";

/** JSON guardado en una línea (respuesta o venta pendiente): objeto o null. */
export function readJson(raw) {
    if (!raw) {
        return null;
    }
    try {
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === "object" ? parsed : null;
    } catch {
        return null;
    }
}

/**
 * Datos de la tarjeta que la respuesta trae y el comercio no debe guardar:
 * BIN (75) y fecha de vencimiento (76). El checklist de Credibanco
 * (IMP318-FT007, módulo 3) permite como máximo los 4 últimos dígitos (54).
 * El servidor también los quita al guardar el pago.
 */
export const CARD_DATA_POSITIONS = new Set(["75", "76"]);

/** Respuesta del datáfono lista para guardar en la línea: sin 75 ni 76. */
export function withoutCardData(values) {
    if (!values || typeof values !== "object") {
        return values;
    }
    return Object.fromEntries(
        Object.entries(values).filter(([position]) => !CARD_DATA_POSITIONS.has(position))
    );
}

/** Odoo 17: pesos colombianos sin decimales (igual que la línea del POS). */
export function formatMoney(value) {
    return new Intl.NumberFormat("es-CO", {
        style: "currency",
        currency: "COP",
        minimumFractionDigits: 0,
        maximumFractionDigits: 0,
    }).format(Number(value) || 0);
}
export const CODE_NO_FINAL_ANSWER = "03";
// The v2 bridge answers {"0":"99"} when its TEF client printed no "Response:"
// line, exactly when the v1 bridge answers "": nothing is known about the sale.
export const CODE_BRIDGE_UNKNOWN = "99";
// The terminal gave up waiting (messages.ini): the sale may or may not have been
// approved, so it is handled as a pending sale, never as a rejection.
export const CODE_TERMINAL_TIMEOUT = "13";

/**
 * Códigos de rechazo definitivo (A-1): el datáfono respondió y no hubo cobro.
 *
 * Todo lo demás —03, 13, 99, cualquier código desconocido, una respuesta
 * vacía o ilegible y un timeout después de enviar— es resultado incierto y pasa
 * a la conciliación guiada (MOD-3): la venta queda pendiente para que el cajero
 * no vuelva a cobrar a ciegas.
 */
export const DEFINITIVE_REJECTION_CODES = new Set([
    "02",
    "05",
    "06",
    "09",
    "10",
    "11",
    "12",
    "15",
]);

/**
 * @param {String} code answer position 0
 * @returns {Boolean} true when the terminal refused and nothing was charged
 */
export function isDefinitiveRejection(code) {
    return DEFINITIVE_REJECTION_CODES.has(String(code ?? ""));
}

/**
 * Maximum length of each message position.
 *
 * Transcribed from the terminal bridge resources
 * (`api_credibanco_dkr/resource/fields.ini`, kept outside this module on purpose):
 *
 *   FIELD_LEN_40/41/80/81/82/84 = 12  FIELD_TYPE = 0 (numeric)  amounts
 *   FIELD_LEN_42             = 10  FIELD_TYPE = 1 (alphanumeric)  cash register
 *   FIELD_LEN_43             = 6   FIELD_TYPE = 0              terminal reference
 *   FIELD_LEN_53             = 10  FIELD_TYPE = 1              transaction number
 *   FIELD_LEN_83             = 12  FIELD_TYPE = 1              operator
 *
 * The bridge pads each field to its length itself (`TefFields.formatField`), so
 * the POS must send the value as it is: never padded, never truncated.  A value
 * longer than the protocol allows is rejected by the terminal as
 * "campo no corresponde" (code 10), so the POS refuses it earlier with a message
 * naming the field instead.
 */
export const FIELD_LIMITS = {
    total: 12,
    iva: 12,
    iac: 12,
    tip: 12,
    cashRegister: 10,
    numberTransaction: 10,
    operator: 12,
    filler: 12,
};

// Positions of the answer the flow depends on.  Documented in
// static/data/fields_credibanco.json, which the backend uses to label the
// stored breakdown.
export const ANSWER = {
    CODE: "0",
    AUTHORIZATION_CODE: "1",
    TRANSACTION_ID: "2",
    TOTAL: "40",
    // «Base de Devolución del IVA» (especificación 1.15): incentivo derogado
    // que se envía en 0 y el datáfono devuelve igual. Odoo 17 lo rotulaba
    // «Compra Neta». No es la propina: la propina solo viaja en la solicitud (81).
    VAT_REFUND_BASE: "80",
    IVA: "41",
    TERMINAL_ID: "42",
    REFERENCE: "43",
    RRN: "44",
    // MOD-8 / A-6: la venta aprobada (OUTPUT_FIELDS_01 del puente) trae el
    // bloque completo del voucher, que el recibo de la caja imprime.
    TERMINAL_NUMBER: "45",
    DATE: "46",
    TIME: "47",
    TRANSACTION_NUMBER: "53",
    // Card franchise of the sale (MOD-4): BRE-B must never be sent an anulación.
    FRANCHISE: "49",
    // Tipo de cuenta (2 caracteres, p. ej. CR, DB): el checklist de Credibanco
    // pide que la factura del POS lo muestre junto al pago con tarjeta.
    ACCOUNT_TYPE: "50",
    INSTALLMENTS: "51",
    LAST_DIGITS: "54",
    MERCHANT: "77",
    ADDRESS: "78",
    CASHIER: "83",
};

// Codes that stop a payment without meaning "the customer declined".
// Títulos y cuerpos de 02, 05, 06, 99 y el genérico: texto exacto de Odoo 17
// (origin/main payment_screen.js, `this.msgs`), pedido por Credibanco.
const RESPONSE_MESSAGES = {
    "02": {
        title: "Transacción rechazada.",
        body: "Fondos Insuficientes – Clave Inválida – Tarjeta Vencida – Transacción Cancelada por Cajero - Sin conexión a internet",
    },
    "05": {
        title: "Transacción negada.",
        body: "Problemas de comunicación, intente de nuevo.",
    },
    "06": {
        title: "Error en la trama.",
        body: "La estructura enviada en la trama es incorrecta, comunicarse con el area de IT.",
    },
    "99": {
        title: "Puerto ocupado.",
        body: "Comportamiento externo desconocido no controlado. Comuniquese con el area de IT.",
    },
    // Infrastructure codes reported by the terminal itself, from
    // api_credibanco_dkr/resource/messages.ini. Without them a malformed packet
    // reads exactly like "the customer declined", which sends the cashier down
    // the wrong path. The bridge also names two I/O errors (MSG_CODE_1,
    // MSG_CODE_2) whose code on the wire is not confirmed, so they are not
    // mapped here rather than guessed: an unmapped code falls through to the
    // generic message, which is honest.
    "09": {
        title: "La función no corresponde.",
        body: "El datáfono no reconoció el tipo de operación. Avise a IT.",
    },
    "10": {
        title: "Campo no corresponde.",
        body: "Un valor enviado no cumple el formato o la longitud que espera el " +
            "datáfono. Revise el número de caja, el número de transacción y los " +
            "importes, y avise a IT.",
    },
    "11": {
        title: "Mensaje no válido.",
        body: "La trama no tiene el formato esperado. Avise a IT.",
    },
    "12": {
        title: "Función no definida.",
        body: "El datáfono no tiene definida esa operación. Avise a IT.",
    },
    "13": {
        title: "Tiempo de espera agotado.",
        body: "El datáfono tardó demasiado en responder. No vuelva a cobrar: pulse " +
            "F1 Consulta en el datáfono y elija lo que ve.",
    },
    // messages.ini: MSG_CODE_15 = ERRORCODE_ACCION_CANCELADA_POR_USUARIO. El
    // usuario canceló la operación antes de que se cobrara: rechazo
    // definitivo, no resultado incierto.
    "15": {
        title: "Operación cancelada en el datáfono.",
        body: "Se canceló la operación en el datáfono. No hubo cobro.",
    },
};

const UNKNOWN_MESSAGE = {
    title: "Transacción rechazada o Declinada.",
    body: "Fondos Insuficientes – Clave Inválida – Tarjeta Vencida – Transacción - Cancelada por Cajero.",
};

/**
 * Recibo (43) en su forma de protocolo: numérico de 6 con ceros a la izquierda.
 * F1 Consulta del DX4000 lo muestra sin ceros («68»), la respuesta lo trae con
 * ellos («000068»): comparar sin normalizar nunca coincide (R-4).
 *
 * @returns {String} "" si no es un número de hasta 6 dígitos
 */
export function normalizeReceipt(value) {
    const text = String(value ?? "").trim();
    return /^\d{1,6}$/.test(text) ? text.padStart(6, "0") : "";
}

/**
 * Código de autorización (1): alfanumérico de 6 según la especificación 1.15,
 * comparado en mayúscula (R-5).
 *
 * @returns {String} "" si no son exactamente 6 letras o dígitos
 */
export function normalizeAuthorization(value) {
    const text = String(value ?? "").trim().toUpperCase();
    return /^[A-Z0-9]{6}$/.test(text) ? text : "";
}

export function getResponseMessage(code) {
    return RESPONSE_MESSAGES[code] || UNKNOWN_MESSAGE;
}

/**
 * LRC checksum used by the terminal: the XOR of every character of the frame
 * (the trailing comma included), as two hexadecimal digits.
 *
 * Uppercase, like the certified test scripts of the bridge
 * (`pruebas/invocar.sh`, `%02X`) and like every frame of the DX4000
 * certification: the MOD-7 tests compare against those frames byte for byte.
 */
export function computeLRC(text) {
    if (!text.length) {
        return "";
    }
    let lrc = text.charCodeAt(0);
    for (let i = 1; i < text.length; i++) {
        lrc ^= text.charCodeAt(i);
    }
    const hex = lrc.toString(16).toUpperCase();
    return hex.length === 1 ? `0${hex}` : hex;
}

/**
 * @param {Integer} type one of TRANSACTION
 * @param {Object} fields values already validated/trimmed by the caller
 * @param {String} terminalName prefix the terminal expects
 * @returns {String} the packet to send
 */
export function buildPacket(type, fields, terminalName) {
    const ordered = [];
    switch (type) {
        case TRANSACTION.SALE:
            ordered.push("01");
            ordered.push(fields.total.value); // 40
            ordered.push(fields.iva.value); // 41
            ordered.push(fields.fieldFiller80.value); // 80
            ordered.push(fields.cashRegister.value); // 42
            ordered.push(fields.numberTransaction.value); // 53
            ordered.push(fields.tip.value); // 81
            ordered.push(fields.iac.value); // 82
            ordered.push(fields.cashier.value); // 83
            ordered.push(`${fields.fieldFiller84.value},`); // 84
            break;
        case TRANSACTION.CANCEL:
            ordered.push("02");
            ordered.push(fields[ANSWER.TERMINAL_ID]); // 42
            ordered.push(fields[ANSWER.REFERENCE]); // 43
            ordered.push(fields[ANSWER.TRANSACTION_NUMBER]); // 53
            ordered.push(fields[ANSWER.CASHIER]); // 83
            // M-9: la compra responde con 87/88 vacíos, pero las pruebas del
            // DX4000 enviaron «0,0» (trama `02,…,<cajero>,0,0,` + LRC). Un
            // campo vacío cambia la trama certificada, así que se rellena.
            ordered.push(fields["87"] || "0"); // 87
            ordered.push(`${fields["88"] || "0"},`); // 88
            break;
        case TRANSACTION.RECOVER:
            // INPUT_FIELDS_00 está vacío: la trama oficial es «00,» + LRC.
            // Las posiciones que el llamador pase se ignoran a propósito.
            ordered.push("00,");
            break;
        default:
            return "";
    }
    const trama = ordered.join(",");
    return `${terminalName}_${trama}${computeLRC(trama)}`;
}

/**
 * Normalises a terminal answer into `{ code, values }` with `values` keyed by
 * protocol position as strings.
 *
 * Two shapes have to be accepted, and only one of them is what the field
 * `functionsFields.ini` describes:
 *
 * - the real bridge serialises a `LinkedHashMap` (WebSocketServer.parseResponse),
 *   so the answer arrives as an OBJECT whose keys are exactly the positions of
 *   `OUTPUT_FIELDS_01` (0, 1, 40, 41, 42, 80, 43 ...).
 * - a plain positional array, which is what an ISO message looks like before the
 *   bridge maps it, and what the development simulator of this module used to
 *   emit.
 *
 * Accepting only one of the two fails silently against the other: an object
 * answer would be reported as "error de trama" on real terminals.
 *
 * @returns {{code: String, values: Object}|null} null when the answer is unusable
 */
export function parseAnswer(raw) {
    let parsed;
    try {
        parsed = JSON.parse(raw);
    } catch (error) {
        return null;
    }
    if (Array.isArray(parsed)) {
        const values = {};
        parsed.forEach((value, position) => {
            values[String(position)] = value;
        });
        return { code: String(parsed[0]), values };
    }
    if (parsed && typeof parsed === "object") {
        const values = {};
        for (const [position, value] of Object.entries(parsed)) {
            values[String(position)] = value;
        }
        const code = values[ANSWER.CODE];
        if (code === undefined) {
            return null;
        }
        return { code: String(code), values };
    }
    return null;
}

/**
 * Normalised form of a reference for comparing what was sent with what the
 * terminal echoes: whitespace trimmed, and a purely numeric value compared as
 * a number (the bridge pads alphanumeric fields with spaces, a numeric field
 * with zeros, and `fields.ini` declares the type per installation).
 */
function referenceKey(value) {
    const text = String(value ?? "").trim();
    if (/^\d+$/.test(text)) {
        return text.replace(/^0+(?=\d)/, "");
    }
    return text.toUpperCase();
}

/**
 * Does a terminal answer belong to the request that sent `expect`?
 *
 * Odoo 17 took the first message of the socket as its answer. The bridge
 * broadcasts every answer to every open connection, so a register that shares
 * a bridge with another one could take a stranger's answer. The rules:
 *
 * - a position present in the answer with a value that differs from the one
 *   sent refuses the answer: it is another transaction's;
 * - a position absent from the answer, or present but empty, proves nothing
 *   (the v2 bridge does not return 53 in a sale; a declined or timed-out answer
 *   may carry blanks), so it does not refuse it...
 * - ...unless `requireMatch`: then at least one position must be present and
 *   equal. The sale asks for it on approvals, so that an approval without
 *   references (the v1 bridge's recovery and anulación answers carry no 42/53)
 *   is never booked as this register's sale.
 * - values are compared after `referenceKey`, so padding and leading zeros are
 *   not a difference.
 *
 * The cashier (83) must never be passed here: it is a first name, not an
 * identifier, and the terminal may return it with its accents changed or in
 * capitals (zero-padded, with a `fields.ini` that declares it numeric).
 * Matching on it made 19.0.1.0.4 ignore genuine answers and leave as "pending"
 * a sale the terminal had already answered.
 *
 * @param {Object} expect position -> value sent
 * @param {Object} values position -> value answered (see parseAnswer)
 * @param {Object} [options]
 * @param {Boolean} [options.requireMatch=false]
 * @returns {Boolean}
 */
export function answerMatches(expect, values, { requireMatch = false } = {}) {
    let matched = false;
    for (const [position, sent] of Object.entries(expect || {})) {
        const expected = referenceKey(sent);
        if (!expected) {
            continue;
        }
        const answered = referenceKey((values || {})[String(position)]);
        if (!answered) {
            continue;
        }
        if (answered !== expected) {
            return false;
        }
        matched = true;
    }
    return requireMatch ? matched : true;
}

/**
 * Values the server tax map uses to say which message position a tax feeds.
 */
export const TAX_KINDS = { VAT: "vat", IAC: "iac" };

/**
 * Split the taxes of an order into the amounts the terminal expects.
 *
 * `perLineTaxes` is a list - one entry per order line - of `{taxId, amount}`
 * objects. Where those numbers live in the order is Odoo-version knowledge and
 * stays in the caller, so this function remains pure and checkable.
 *
 * Classification comes from the map the server built out of the tax *group*
 * names. Non-positive amounts never travel (withholdings are not part of the
 * message), and amounts whose tax is absent from the map land in `other`, which
 * lets the caller tell "no taxes" apart from "taxes I was not told how to
 * report".
 *
 * @returns {{vat: number, iac: number, classified: number, other: number}}
 */
export function taxBreakdown(taxMap, perLineTaxes) {
    let vat = 0;
    let iac = 0;
    let classified = 0;
    let other = 0;

    for (const lineTaxes of perLineTaxes || []) {
        for (const entry of lineTaxes || []) {
            const amount = Number(entry?.amount) || 0;
            if (amount <= 0) {
                continue;
            }
            const kind = (taxMap || {})[entry?.taxId];
            if (kind === TAX_KINDS.VAT) {
                vat += amount;
                classified += amount;
            } else if (kind === TAX_KINDS.IAC) {
                iac += amount;
                classified += amount;
            } else {
                other += amount;
            }
        }
    }

    return { vat, iac, classified, other };
}

/**
 * Amount actually charged, as the terminal reports it: position 40.
 *
 * Contract of Odoo 17 (origin/main payment_screen.js): the line took
 * `parseFloat(r[40] + r[81])`, and since a sale answer never carries 81
 * (OUTPUT_FIELDS_01) that was exactly position 40 ("40 = valueOrder + taxes +
 * tip", per the 17 comment). Position 80 is the derogated VAT refund base, not a tip: adding it
 * would book roughly twice what was charged the day the bridge fills it (in the
 * 67 924 Credibanco payments of production it is always 0, so this keeps 17's
 * amounts and stays safe if that changes). POS-API-CREDIBANCO-INT-0001.
 */
export function getChargedAmount(values) {
    const raw = values[ANSWER.TOTAL];
    if (raw === undefined || raw === null || String(raw).trim() === "") {
        return null;
    }
    const total = Number(raw);
    return Number.isFinite(total) ? total : null;
}

/**
 * One protocol text field, checked against the length the terminal accepts.
 *
 * Nothing is ever cut here: an identifier that does not fit is an error that IT
 * has to see (a silently shortened cash register or transaction number can be
 * paired with somebody else's answer), so the caller refuses the payment and
 * reports which field and how long the value was.
 *
 * @returns {{value: String, digits: Integer, overflow: Boolean}}
 */
export function protocolField(label, value, digits) {
    const text = String(value ?? "");
    return { label, value: text, digits, overflow: text.length > digits };
}

/**
 * Currency amount as the terminal expects it: whole units, no separators.
 */
export function protocolAmount(label, value, digits) {
    const rounded = Math.round(Number(value) || 0);
    return protocolField(label, rounded, digits);
}

/**
 * Position 83 of the message: the cashier, as Odoo 17 sent it (the first word
 * of the name), cut to the 12 characters the protocol allows.
 *
 * Unlike 42 and 53, the 83 is only a label of who charged (it is printed on
 * the voucher); the answer is matched and the anulación is built on 42/53, so
 * cutting it is safe. Odoo 17 refused the whole charge instead, which blocked
 * card payments for anyone with a first name longer than 12 letters
 * ("Administrator").
 */
export function cashierCode(name, digits = FIELD_LIMITS.operator) {
    const first = String(name ?? "").trim().split(/\s+/)[0] || "";
    return first.slice(0, digits);
}

/**
 * Position 42 of the message: the cash register, composed the way the Odoo 17
 * integration always built it -- the POS session id concatenated with the
 * cashier id, with no separator.
 *
 * This is not an invention of the migration: it is the serialisation Credibanco
 * certified, so it has to stay byte-identical.  What 17 got wrong -- silently
 * truncating a value that overflowed the 10 characters the protocol allows -- is
 * not reproduced: an identifier that does not fit is refused, never shortened,
 * because a shortened cash register could be echoed back against another box's
 * sale when a payment is cancelled.
 *
 * @returns {{value: String, digits: Integer, overflow: Boolean}}
 */
export function cashRegisterRepresentation(sessionId, cashierId, digits = FIELD_LIMITS.cashRegister) {
    const value = `${sessionId ?? ""}${cashierId ?? ""}`;
    return { value, digits, overflow: value.length > digits };
}
