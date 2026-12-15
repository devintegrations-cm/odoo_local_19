#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Simulador de datáfono Credibanco para probar el POS sin hardware.

Utilidad de desarrollo: no la importa Odoo ni forma parte de la instalación del
modulo.  Se corre en la maquina del datáfono (o en cualquier host que el
metodo de pago tenga configurado como "Host del puente") y el POS habla con
el por WebSocket, igual que con el dispositivo real.

    python3 credibanco_fake_terminal.py --port 8080 --outcome approved

Suites de resultados (`--outcome`):
    approved       respuesta 00, cobro aprobado (40 = TOTAL + PROPINA enviados, 80 = 0)
    rejected       respuesta 02, el cliente declina
    no-answer      no contesta: sirve para ver el timeout y la conciliacion guiada
    pending        la venta queda "03" (sin respuesta final): conciliacion guiada
    recover        la venta queda "03" y la recuperacion (funcion 00) la entrega
                   aprobada: prueba la "Recuperacion automatica" del metodo
    bre-b          venta aprobada como BRE-B; la anulacion se rechaza (02/XX)
    unknown-code   responde un codigo fuera de la lista blanca (77)
    empty-answer   responde una trama vacia: ilegible, resultado incierto
    bad-lrc        el datdfono responde 06 (error de trama) aunque la trama sea valida

El servidor valida el LRC de cada trama entrante, asi que tambien comprueba que
el POS arma bien los paquetes.
"""
import argparse
import base64
import hashlib
import json
import socket
import struct
import sys
import threading

WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

OP_TEXT = 0x1
OP_CLOSE = 0x8
OP_PING = 0x9


def compute_lrc(text):
    """Same checksum the terminal expects, matching the POS implementation.

    Hexadecimal en mayúscula, igual que `pruebas/invocar.sh` del puente
    (`%02X`) y que las tramas certificadas del DX4000.
    """
    if not text:
        return ""
    acc = ord(text[0])
    for char in text[1:]:
        acc ^= ord(char)
    return format(acc, "02X")


def split_packet(payload):
    """`name_<campos><lrc>` -> (name, [campos], lrc, trama-sin-nombre)."""
    name, _, rest = payload.partition("_")
    fields_and_lrc = rest
    lrc = fields_and_lrc[-2:]
    trama = fields_and_lrc[:-2]
    return name, trama.split(","), lrc, trama


# Positions each answer really carries, straight out of
# api_credibanco_dkr/resource/functionsFields.ini (OUTPUT_FIELDS_**).  The
# bridge serialises these as a JSON OBJECT keyed by position, which is why the
# simulator must not answer with a bare array: the POS would see a shape that no
# real device produces.
OUTPUT_FIELDS = {
    # functionsFields.ini 1.26 (dic_2026). Ojo: el mapa fijo del puente para 00
    # aun es el de 1.21; hay que alinearlo antes de encender la recuperacion.
    "00": [0, 1, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 54,
           75, 76, 77, 78, 79, 85, 86, 63],                  # Recuperacion
    "01": [0, 1, 40, 41, 42, 80, 43, 44, 45, 46, 47, 48, 49, 50, 51, 53, 54,
           75, 76, 77, 78, 79, 83, 85, 86, 87, 88],           # Compra
    "02": [0, 1, 40, 41, 80, 43, 44, 45, 46, 47, 48, 49, 50, 51, 54,
           75, 76, 77, 78, 79, 89, 90],                       # Anulacion
}


def build_answer(code, total="0", iva="0", tip="0", iac="0", terminal_id="",
                 transaction_number="", cashier="", reference="", auth="A12345",
                 tx="TX999", operation="01", franchise=""):
    """Answer of `operation`, as a JSON object keyed by protocol position.

    The positions the POS sent (42, 53, 83, 40, 41) are echoed back: a device
    does not invent them, and echoing is what lets the simulator prove that
    the cancellation reuses the right references.  Position 43 is the
    device's own reference.

    Note there is no 81 (tip) nor 82 (IAC) in any answer: they are request-only.
    Position 40 echoes total + tip ("40 = valueOrder + taxes + tip", comment of
    the Odoo 17 module) and position 80 (VAT refund base) is always "0", which is
    what the 67 924 Credibanco payments stored in production show. The DX4000
    confirmed both (pruebas 18-19, 2026-12-10): 40 = total + tip, and 80 (the
    derogated VAT refund base, labelled «Compra Neta» in 17) comes back as sent.
    """
    values = {
        "0": code,
        "1": auth,
        "2": tx,
        "40": str(_amount(total) + _amount(tip)),
        "41": str(iva),
        "42": str(terminal_id),
        "43": str(reference),
        "49": str(franchise),
        "53": str(transaction_number),
        "80": "0",
        "81": str(tip),
        "82": str(iac),
        "83": str(cashier),
    }
    answer = {}
    for position in OUTPUT_FIELDS.get(operation, OUTPUT_FIELDS["01"]):
        answer[str(position)] = values.get(str(position), "")
    return json.dumps(answer)


def _amount(value):
    try:
        return int(str(value or "0").strip() or "0")
    except ValueError:
        return 0


# Codes used by this simulator for the cases the protocol has no dedicated one.
CODE_UNKNOWN_TRANSACTION = "91"


def read_frame(conn):
    """One WebSocket frame -> (opcode, str payload) or None when closed."""
    header = _read_exact(conn, 2)
    if header is None:
        return None
    first, second = header[0], header[1]
    opcode = first & 0x0F
    masked = second & 0x80
    length = second & 0x7F
    if length == 126:
        raw = _read_exact(conn, 2)
        length = struct.unpack(">H", raw)[0]
    elif length == 127:
        length = struct.unpack(">Q", _read_exact(conn, 8))[0]
    mask = _read_exact(conn, 4) if masked else None
    data = _read_exact(conn, length) if length else b""
    if data is None:
        return None
    if mask:
        data = bytes(b ^ mask[i % 4] for i, b in enumerate(data))
    return opcode, data.decode("utf-8", "replace")


def write_frame(conn, text):
    payload = text.encode("utf-8")
    header = bytes([0x80 | OP_TEXT])
    length = len(payload)
    if length < 126:
        header += bytes([length])
    elif length < 65536:
        header += bytes([126]) + struct.pack(">H", length)
    else:
        header += bytes([127]) + struct.pack(">Q", length)
    conn.sendall(header + payload)


def _read_exact(conn, count):
    buffer = b""
    while len(buffer) < count:
        chunk = conn.recv(count - len(buffer))
        if not chunk:
            return None
        buffer += chunk
    return buffer


def handshake(conn):
    request = b""
    while b"\r\n\r\n" not in request:
        chunk = conn.recv(4096)
        if not chunk:
            return False
        request += chunk
    headers = {}
    for line in request.decode("latin-1").split("\r\n")[1:]:
        key, _, value = line.partition(":")
        headers[key.strip().lower()] = value.strip()
    key = headers.get("sec-websocket-key")
    if not key:
        conn.sendall(b"HTTP/1.1 400 Bad Request\r\n\r\n")
        return False
    accept = base64.b64encode(hashlib.sha1((key + WS_GUID).encode()).digest()).decode()
    response = (
        "HTTP/1.1 101 Switching Protocols\r\n"
        "Upgrade: websocket\r\n"
        "Connection: Upgrade\r\n"
        "Sec-WebSocket-Accept: %s\r\n\r\n" % accept
    )
    conn.sendall(response.encode())
    return True


class Terminal:
    """Scripted behaviour of the device, shared by every connection.

    Approved sales are remembered by ``(42, 53)`` so an anulación can only
    succeed for a transaction that really exists: without that, a duplicated
    or invented transaction number would be silently "approved" and a real
    collision would never show up during development.
    """

    def __init__(self, outcome, terminal_name):
        self.outcome = outcome
        self.terminal_name = terminal_name
        self.sales = {}
        self.last_sale = None
        self.lock = threading.Lock()
        self._reference = 0

    def _next_reference(self):
        self._reference += 1
        return "%06d" % self._reference

    def respond(self, payload):
        name, fields, checksum, trama = split_packet(payload)
        if name != self.terminal_name:
            # The device only answers to its own name; silence is a real mode.
            return None
        if compute_lrc(trama) != checksum:
            return build_answer("06")
        code = fields[0]
        with self.lock:
            if code == "01":  # compra
                return self._sale(fields)
            if code == "02":  # anulacion
                return self._cancel(fields)
            if code == "00":  # recuperacion de la ultima transaccion
                return self._recover()
        return build_answer("06")

    def _sale(self, fields):
        def value(index, default="0"):
            return fields[index] if index < len(fields) and fields[index] != "" else default

        sale = {
            # 01,40,41,80,42,53,81,82,83,84 (TEF 1.26): el 80 va en la
            # posición 3 y corre 42/53/81/82/83 un lugar.
            "total": value(1),
            "iva": value(2),
            "terminal_id": value(4, self.terminal_name),
            "transaction_number": value(5),
            "tip": value(6),
            "iac": value(7),
            "cashier": value(8),
            "reference": self._next_reference(),
        }
        key = (sale["terminal_id"], sale["transaction_number"])
        if key in self.sales:
            # A duplicated transaction number is a defect on the caller side.
            return build_answer(CODE_UNKNOWN_TRANSACTION, reference=sale["reference"],
                                operation="01")
        if self.outcome == "rejected":
            return self._answer("02", sale)
        if self.outcome == "no-answer":
            return None
        if self.outcome == "bad-lrc":
            return build_answer("06")
        if self.outcome == "empty-answer":
            # An unreadable frame: the POS must treat it as an uncertain
            # result, not as a rejection.
            return ""
        if self.outcome == "unknown-code":
            # A code outside the whitelist (02, 05, 06, 09-12, 15): answered,
            # but the POS cannot tell what happened, so it reconciles.
            return self._answer("77", sale)
        if self.outcome == "bre-b":
            self.sales[key] = sale
            return self._answer("00", dict(sale, franchise="BRE-B"))
        if self.outcome in ("pending", "recover"):
            self.sales[key] = sale
            self.last_sale = sale
            return self._answer("03", sale)
        self.sales[key] = sale
        return self._answer("00", sale)

    def _cancel(self, fields):
        def value(index, default=""):
            return fields[index] if index < len(fields) else default

        key = (value(1), value(3))
        sale = self.sales.get(key)
        if sale is None:
            return build_answer(
                CODE_UNKNOWN_TRANSACTION,
                terminal_id=key[0],
                transaction_number=key[1],
                operation="02",
            )
        if self.outcome == "bre-b":
            # The acquirer refuses to reverse a BRE-B sale: on the DX4000 it is
            # a «02» with code «XX» and every field in zeros (pruebas 15-17).
            # MOD-4: the POS must not even send this; if it does, it says no.
            return build_answer(
                "02",
                terminal_id=key[0],
                transaction_number=key[1],
                operation="02",
            )
        if self.outcome == "no-answer":
            return None
        del self.sales[key]
        return self._answer(
            "00",
            dict(sale, reference=value(2) or sale["reference"]),
            operation="02",
        )

    def _recover(self):
        # The official recovery carries no fields ("00,"): it returns the
        # device's last transaction. The DX4000 answers "03" without data, which
        # is what every outcome but "recover" reproduces.
        if self.outcome == "recover" and self.last_sale is not None:
            return self._answer("00", self.last_sale, operation="00")
        return build_answer("03", operation="00")

    def _answer(self, code, sale, operation="01"):
        return build_answer(
            code,
            total=sale["total"],
            iva=sale["iva"],
            tip=sale["tip"],
            iac=sale["iac"],
            terminal_id=sale["terminal_id"],
            transaction_number=sale["transaction_number"],
            cashier=sale["cashier"],
            reference=sale["reference"],
            operation=operation,
            franchise=sale.get("franchise", ""),
        )


def serve(conn, terminal):
    conn.settimeout(3600)
    try:
        if not handshake(conn):
            return
        while True:
            frame = read_frame(conn)
            if frame is None:
                return
            opcode, text = frame
            if opcode == OP_CLOSE:
                return
            if opcode == OP_PING:
                write_frame(conn, "")
                continue
            if opcode != OP_TEXT:
                continue
            answer = terminal.respond(text)
            print("  trama  <- %s" % text)
            if answer is None:
                print("  (sin respuesta, a proposito)")
                continue
            print("  respuesta -> %s" % answer)
            write_frame(conn, answer)
    except (OSError, ValueError) as error:
        print("  conexion terminada: %s" % error, file=sys.stderr)
    finally:
        conn.close()


def selftest():
    """Proves that this tool and the POS agree on the framing and the echo."""
    def packet(trama):
        return "dataf001_" + trama + compute_lrc(trama)

    # Odoo 17 contract: 84 travels as "0" (`...,<cajero>,0,` + LRC).
    sale_trama = "01,25000,3991,0,12905,000042,2000,2500,Juan,0,"
    terminal = Terminal("approved", "dataf001")
    answer = json.loads(terminal.respond(packet(sale_trama)))

    # The answer is a JSON object keyed by protocol position, and it only carries
    # the positions of OUTPUT_FIELDS_01 (no 81, no 82): an array-shaped answer
    # would be a shape no real device produces.
    assert answer["0"] == "00", answer
    assert answer["40"] == "27000" and answer["41"] == "3991", answer
    assert answer["42"] == "12905" and answer["53"] == "000042", answer
    assert answer["83"] == "Juan" and answer["43"], answer
    assert "81" not in answer and "82" not in answer, sorted(answer)
    assert answer["80"] == "0", answer

    name, fields, checksum, trama = split_packet(packet(sale_trama))
    assert name == "dataf001" and compute_lrc(trama) == checksum
    assert fields[1] == "25000" and fields[3] == "0" and fields[9] == "0", fields

    # The same (42, 53) twice must be refused, not approved twice.
    duplicate = json.loads(terminal.respond(packet(sale_trama)))
    assert duplicate["0"] == CODE_UNKNOWN_TRANSACTION, duplicate

    # Cancelling a transaction number the device never saw is refused (42, 53 is
    # the key the terminal looks the sale up by).
    unknown = json.loads(terminal.respond(packet("02,12905,000099,999999,Juan,,2,")))
    assert unknown["0"] == CODE_UNKNOWN_TRANSACTION, unknown

    # ... while cancelling a real one echoes the references of the sale, and its
    # answer has no 42/53 (OUTPUT_FIELDS_02), which is why the POS cannot match
    # that answer by the request and must rely on the bridge replying in order.
    cancel = json.loads(
        terminal.respond(packet("02,12905,%s,000042,Juan,,2," % answer["43"]))
    )
    assert cancel["0"] == "00" and cancel["43"] == answer["43"], cancel
    assert "42" not in cancel and "53" not in cancel, sorted(cancel)

    # A terminal that does not recognise the message name stays silent, which is
    # what the POS timeout has to cover.
    other_name = "01,10,0,x,1,0,0,Ana,"
    assert terminal.respond("otra_" + other_name + compute_lrc(other_name)) is None

    # pending: the sale stays "03", the POS opens the guided reconciliation,
    # and the recovery answers "03" without data, like the DX4000.
    pending = Terminal("pending", "dataf001")
    pending_answer = json.loads(pending.respond(packet(sale_trama)))
    assert pending_answer["0"] == "03", pending_answer
    assert json.loads(pending.respond(packet("00,")))["0"] == "03"

    # recover: the sale stays "03" and the recovery returns it approved, with
    # the cash register (42) and the amount the POS matches against.
    recovering = Terminal("recover", "dataf001")
    assert json.loads(recovering.respond(packet(sale_trama)))["0"] == "03"
    recovered = json.loads(recovering.respond(packet("00,")))
    assert recovered["0"] == "00" and recovered["40"] == "27000", recovered
    assert recovered["42"] == "12905" and "53" not in recovered, sorted(recovered)

    # bre-b: the sale carries the franchise (49) and the anulación is refused
    # with a definitive rejection instead of being reversed.
    breb = Terminal("bre-b", "dataf001")
    breb_sale = json.loads(breb.respond(packet(sale_trama)))
    assert breb_sale["0"] == "00" and breb_sale["49"] == "BRE-B", breb_sale
    breb_cancel = json.loads(
        breb.respond(packet("02,12905,%s,000042,Juan,,2," % breb_sale["43"]))
    )
    assert breb_cancel["0"] == "02", breb_cancel
    breb_again = json.loads(
        breb.respond(packet("02,12905,%s,000042,Juan,,2," % breb_sale["43"]))
    )
    assert breb_again["0"] == "02", breb_again  # refused again: the sale was kept

    # unknown-code: answered with a code outside the whitelist (77).
    unknown = Terminal("unknown-code", "dataf001")
    unknown_answer = json.loads(unknown.respond(packet(sale_trama)))
    assert unknown_answer["0"] == "77", unknown_answer

    # empty-answer: an unreadable frame, which the POS must not read as a
    # rejection.
    empty = Terminal("empty-answer", "dataf001")
    assert empty.respond(packet(sale_trama)) == ""

    print("selftest OK: respuestas por posicion, eco de referencias, duplicados, "
          "venta sin respuesta final, recuperacion, anulacion, BRE-B, codigo desconocido y trama vacia")
    return 0


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", default="0.0.0.0")
    parser.add_argument("--port", type=int, default=8080)
    parser.add_argument("--name", default="dataf001", help="Nombre de la terminal")
    parser.add_argument(
        "--outcome",
        default="approved",
        choices=(
            "approved",
            "rejected",
            "no-answer",
            "pending",
            "recover",
            "bre-b",
            "unknown-code",
            "empty-answer",
            "bad-lrc",
        ),
    )
    parser.add_argument("--selftest", action="store_true")
    args = parser.parse_args()

    if args.selftest:
        return selftest()

    terminal = Terminal(args.outcome, args.name)
    listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    listener.bind((args.host, args.port))
    listener.listen(16)
    print(
        "Datfono falso Credibanco en ws://%s:%d/ws  (outcome=%s, nombre=%s)"
        % (args.host if args.host != "0.0.0.0" else "este-equipo", args.port, args.outcome, args.name)
    )
    try:
        while True:
            conn, peer = listener.accept()
            print("conexion de %s" % (peer,))
            threading.Thread(target=serve, args=(conn, terminal), daemon=True).start()
    except KeyboardInterrupt:
        print("\nterminado")
    finally:
        listener.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
