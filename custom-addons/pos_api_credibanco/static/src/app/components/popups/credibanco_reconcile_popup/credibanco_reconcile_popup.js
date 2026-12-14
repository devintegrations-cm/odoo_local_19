/** @odoo-module */

import { _t } from "@web/core/l10n/translation";
import { Component, useState } from "@odoo/owl";
import { Dialog } from "@web/core/dialog/dialog";
import {
    normalizeAuthorization,
    normalizeReceipt,
} from "@pos_api_credibanco/app/utils/payment/credibanco_protocol";

/**
 * MOD-3: conciliación guiada de una operación sin respuesta final del DX4000.
 *
 * El cajero consulta el estado en el datáfono (F1 Consulta) y elige lo que ve;
 * este formulario solo recoge la elección (y, para aprobar, los datos que el
 * datáfono muestra). Que esos datos coincidan con el pago —el monto, y en la
 * anulación la autorización y el recibo contra el pago original— lo decide
 * quien abre el diálogo (`credibanco_reconcile.js`), no este componente.
 *
 * Awaited through makeAwaitable(): the payload is one of
 *   {option: "approved" | "absent" | "other" | "anulation_ok", authorization?,
 *    receipt?, amount?} and nothing when dismissed with escape or backdrop.
 */
export class CredibancoReconcilePopup extends Component {
    static template = "pos_api_credibanco.CredibancoReconcilePopup";
    static components = { Dialog };
    static props = {
        title: { type: String, optional: true },
        mode: { type: String }, // "sale" | "anulation"
        info: { type: Array, optional: true },
        getPayload: { type: Function, optional: true },
        close: Function,
    };
    static defaultProps = {
        title: "",
        info: [],
        getPayload: undefined,
    };

    setup() {
        this.state = useState({
            step: "options", // "options" | "digits" | "confirm_absent"
            option: null,
            authorization: "",
            receipt: "",
            amount: "",
            error: "",
        });
        this.labels = {
            approved: _t("La compra aparece APROBADA"),
            absent: _t("No aparece, o aparece rechazada"),
            other: _t("Aparece una ANULACIÓN u otra operación"),
            anulationOk: _t("Aparece la ANULACIÓN aprobada"),
            anulationAbsent: _t("No aparece"),
            instruction: _t("En el datáfono pulse F1 Consulta y elija lo que ve:"),
            authLabel: _t("Autorización (6 letras o números)"),
            receiptLabel: _t("Recibo (hasta 6 dígitos)"),
            amountLabel: _t("Monto que muestra el datáfono"),
            amountPlaceholder: _t("Sin comas ni puntos"),
            digitsHelp: _t(
                "Digite los números tal como los muestra el datáfono y confirme."
            ),
            absentConfirm: _t("El datáfono NO muestra esta compra aprobada"),
            confirm: _t("Confirmar"),
            back: _t("Volver"),
            yesContinue: _t("Sí, continuar"),
        };
    }

    get isSale() {
        return this.props.mode === "sale";
    }

    dismiss() {
        this.props.close();
    }

    optionApproved() {
        this._toDigits("approved");
    }

    optionAnulationOk() {
        this._toDigits("anulation_ok");
    }

    optionAbsent() {
        if (this.isSale) {
            // Antes de habilitar el nuevo cobro el cajero declara explícitamente
            // que el datáfono NO muestra la compra aprobada.
            this.state.step = "confirm_absent";
            return;
        }
        this.props.getPayload?.({ option: "absent" });
        this.props.close();
    }

    optionOther() {
        this.props.getPayload?.({ option: "other" });
        this.props.close();
    }

    confirmAbsent() {
        this.props.getPayload?.({ option: "absent" });
        this.props.close();
    }

    backToOptions() {
        this.state.step = "options";
        this.state.error = "";
    }

    confirmDigits() {
        // R-5: la autorización es alfanumérica de 6 (especificación 1.15).
        // R-4: el recibo se digita como lo muestra F1 («68») y se normaliza a
        // los 6 dígitos del protocolo («000068»).
        const authorization = normalizeAuthorization(this.state.authorization);
        const receipt = normalizeReceipt(this.state.receipt);
        if (!authorization) {
            this.state.error = _t(
                "La autorización debe tener exactamente 6 letras o números."
            );
            return;
        }
        if (!receipt) {
            this.state.error = _t("El recibo debe tener entre 1 y 6 dígitos.");
            return;
        }
        const payload = { option: this.state.option, authorization, receipt };
        if (this.isSale) {
            // El monto se digita como se ve en el datáfono: sin separadores.
            const amount = this.state.amount.replace(/[\s.,]/g, "");
            if (!/^\d{1,12}$/.test(amount)) {
                this.state.error = _t(
                    "El monto debe ser un número entero, sin comas ni puntos."
                );
                return;
            }
            payload.amount = amount;
        }
        this.props.getPayload?.(payload);
        this.props.close();
    }

    _toDigits(option) {
        this.state.step = "digits";
        this.state.option = option;
        this.state.error = "";
        this.state.authorization = "";
        this.state.receipt = "";
        this.state.amount = "";
    }
}
