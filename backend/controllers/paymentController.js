const neonetService = require("../services/neonetService");
const { pool } = require("../src/db");

function formatAmount(amount) {
  const numeric = Number(amount);
  if (Number.isNaN(numeric)) throw new Error("Monto invalido");
  return String(Math.round(numeric * 100));
}

function getCardType(cardNumber) {
  if (/^4/.test(cardNumber)) return "001";
  if (/^(5[1-5]|2[2-7])/.test(cardNumber)) return "002";
  return "";
}

function getCardBrandLabel(cardNumber) {
  if (/^4/.test(cardNumber)) return "VISA";
  if (/^(5[1-5]|2[2-7])/.test(cardNumber)) return "MASTERCARD";
  return "TARJETA";
}

function maskCardNumber(cardNumber) {
  const digits = String(cardNumber || "").replace(/\D/g, "");
  if (digits.length < 4) return "XXXX-XXXX-XXXX-XXXX";
  return `XXXX-XXXX-XXXX-${digits.slice(-4)}`;
}

function normalizeExpirationDate(value) {
  const digits = String(value || "").replace(/\D/g, "");
  if (!/^\d{4}$/.test(digits)) {
    throw new Error("La fecha de expiracion debe tener 4 digitos.");
  }

  const month = digits.slice(0, 2);
  const year = digits.slice(2, 4);
  const monthNumber = Number(month);
  if (!Number.isInteger(monthNumber) || monthNumber < 1 || monthNumber > 12) {
    throw new Error("El mes de expiracion no es valido.");
  }

  // NeoPay requiere YYMM.
  return `${year}${month}`;
}

function isApproved(code) {
  return code === "00" || code === "10";
}

function getPaymentStatus(code) {
  if (code === "00" || code === "10") return "approved";
  if (code === "91") return "timeout";
  return "rejected";
}

async function reserveSystemsTraceNo() {
  const result = await pool.query(
    `INSERT INTO payment_trace_counter (id, last_value, updated_at)
     VALUES (1, 1, NOW())
     ON CONFLICT (id)
     DO UPDATE SET
       last_value = CASE
         WHEN payment_trace_counter.last_value >= 999999 THEN 1
         ELSE payment_trace_counter.last_value + 1
       END,
       updated_at = NOW()
     RETURNING last_value`
  );

  return String(Number(result.rows[0]?.last_value || 1)).padStart(6, "0");
}

async function buildBasePayload() {
  return {
    MessageTypeId: "",
    ProcessingCode: "",
    SystemsTraceNo: await reserveSystemsTraceNo(),
    TimeLocalTrans: "",
    DateLocalTrans: "",
    PosEntryMode: "012",
    Nii: "003",
    PosConditionCode: "00",
    AdditionalData: "",
    OrderInformation: "",
    FormatId: "1",
    Merchant: {
      TerminalId: process.env.NEOPAY_TERMINAL_ID,
      CardAcqId: process.env.NEOPAY_CARD_ACQ_ID
    },
    Card: {
      Type: "",
      PrimaryAcctNum: "",
      DateExpiration: "",
      Cvv2: "",
      Track2Data: "",
      CardTokenId: "",
      UniqueCodeofBeneciary: ""
    },
    Amount: {
      AmountTrans: "",
      AmountDiscount: "",
      RateDiscount: "",
      AdditionalAmounts: "",
      TaxDetail: []
    },
    PrivateUse60: { BatchNumber: "" },
    PrivateUse63: {
      LodgingFolioNumber14: "",
      NationalCard25: "",
      HostReferenceData31: "",
      TaxAmount1: ""
    },
    TokenManagement: { Type: "", ActionMethod: "" },
    Customer: {
      CustomerTokenId: "",
      FirstName: "",
      LastName: "",
      TaxId: "",
      IdentificationType: "",
      PersonalId: "",
      Email: "",
      PhoneNumber: ""
    },
    BillTo: {
      FirstName: "",
      LastName: "",
      Company: "",
      AddressOne: "",
      AddressTwo: "",
      Locality: "",
      AdministrativeArea: "",
      PostalCode: "",
      Country: "",
      Email: "",
      PhoneNumber: ""
    },
    ShipTo: {
      DefaultSt: "",
      FirstName: "",
      LastName: "",
      Company: "",
      AddressOne: "",
      AddressTwo: "",
      Locality: "",
      AdministrativeArea: "",
      PostalCode: "",
      Country: "",
      Email: "",
      PhoneNumber: "",
      ShippingAddressTokenId: ""
    },
    PaymentInstrument: { PaymentInstrumentTokenId: "" },
    CustomerPaymentInstrument: {
      CustomerPaymentInstrumentTokenId: "",
      DefaultCpi: ""
    },
    PayerAuthentication: {
      Step: "",
      UrlCommerce: "",
      ReferenceId: ""
    }
  };
}

async function executeAutomaticReverse(originalPayload, shopperIP) {
  const reversePayload = {
    ...originalPayload,
    MessageTypeId: "0400",
    ProcessingCode: "000000"
  };

  return neonetService.sendTransaction(reversePayload, shopperIP);
}

function buildVoucher(payment) {
  const raw = payment?.raw_response && typeof payment.raw_response === "object"
    ? payment.raw_response
    : {};

  const datePart = String(raw.DateLocalTrans || "").trim();
  const timePart = String(raw.TimeLocalTrans || "").trim();
  const remoteTimestamp = datePart || timePart
    ? `${datePart || "N/D"} ${timePart || ""}`.trim()
    : null;

  return {
    payment_method: "NeoNet",
    transaction_date: remoteTimestamp || payment.created_at,
    amount: payment.status === "cancelled" ? -Math.abs(Number(payment.amount || 0)) : payment.amount,
    cardholder_name: payment.cardholder_name || "N/D",
    card_brand: payment.card_brand || "N/D",
    masked_card: payment.masked_card || "XXXX-XXXX-XXXX-XXXX",
    reference_number: payment.reference_number,
    authorization_code: payment.authorization_code,
    affiliation: process.env.NEOPAY_CARD_ACQ_ID || null,
    audit_number: payment.audit_number,
    status: payment.status
  };
}

exports.createPayment = async (req, res) => {
  try {
    const {
      submission_id,
      amount,
      cardholder_name,
      card_number,
      expiration_date,
      cvv
    } = req.body || {};

    if (!submission_id || !amount || !card_number || !expiration_date || !cvv) {
      return res.status(400).json({
        ok: false,
        message: "Faltan campos obligatorios"
      });
    }

    const normalizedExpirationDate = normalizeExpirationDate(expiration_date);
    const payload = await buildBasePayload();

    payload.MessageTypeId = "0200";
    payload.ProcessingCode = "000000";
    payload.Card.Type = getCardType(card_number);
    payload.Card.PrimaryAcctNum = card_number;
    payload.Card.DateExpiration = normalizedExpirationDate;
    payload.Card.Cvv2 = cvv;
    payload.Amount.AmountTrans = formatAmount(amount);

    const shopperIP = req.ip || req.headers["x-forwarded-for"] || "127.0.0.1";
    const neoResponse = await neonetService.sendTransaction(payload, shopperIP);
    const paymentStatus = getPaymentStatus(neoResponse.ResponseCode);

    if (paymentStatus === "timeout") {
      try {
        neoResponse.reverse = await executeAutomaticReverse(payload, shopperIP);
      } catch {
        neoResponse.reverse_error = {
          message: "No se pudo ejecutar la reversa automatica"
        };
      }
    }

    const result = await pool.query(
      `INSERT INTO payments (
        submission_id,
        amount,
        status,
        authorization_code,
        reference_number,
        audit_number,
        masked_card,
        response_code,
        cardholder_name,
        card_brand,
        raw_response
      )
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
      RETURNING *`,
      [
        submission_id,
        Number(amount),
        paymentStatus,
        neoResponse.AuthIdResponse || null,
        neoResponse.RetrievalRefNo || null,
        neoResponse.SystemsTraceNo || payload.SystemsTraceNo,
        maskCardNumber(card_number),
        neoResponse.ResponseCode || null,
        cardholder_name ? String(cardholder_name).trim().slice(0, 80) : null,
        getCardBrandLabel(card_number),
        neoResponse
      ]
    );

    return res.json({
      ok: true,
      status: paymentStatus,
      message:
        paymentStatus === "timeout"
          ? "La transaccion excedio el tiempo de espera."
          : paymentStatus === "approved"
            ? "Pago aprobado correctamente"
            : "Pago rechazado",
      payment: result.rows[0],
      neo_response: neoResponse
    });
  } catch (error) {
    console.error("createPayment:", error.message);
    return res.status(500).json({
      ok: false,
      message: error.message || "Error procesando pago"
    });
  }
};

exports.cancelPayment = async (req, res) => {
  try {
    const payment = (
      await pool.query(`SELECT * FROM payments WHERE id = $1`, [req.params.id])
    ).rows[0];

    if (!payment) {
      return res.status(404).json({
        ok: false,
        message: "Pago no encontrado"
      });
    }

    if (payment.status === "cancelled") {
      return res.status(400).json({
        ok: false,
        message: "El pago ya fue anulado"
      });
    }

    if (payment.status !== "approved") {
      return res.status(400).json({
        ok: false,
        message: "Solo se pueden anular pagos aprobados"
      });
    }

    const payload = await buildBasePayload();
    payload.MessageTypeId = "0200";
    payload.ProcessingCode = "020000";
    payload.SystemsTraceNo = payment.audit_number || payload.SystemsTraceNo;

    const shopperIP = req.ip || req.headers["x-forwarded-for"] || "127.0.0.1";
    const neoResponse = await neonetService.sendTransaction(payload, shopperIP);

    if (!isApproved(neoResponse.ResponseCode)) {
      return res.status(400).json({
        ok: false,
        message: "Anulacion rechazada",
        neo_response: neoResponse
      });
    }

    const updated = await pool.query(
      `UPDATE payments
       SET status = 'cancelled',
           response_code = $1,
           raw_response = $2,
           updated_at = NOW()
       WHERE id = $3
       RETURNING *`,
      [neoResponse.ResponseCode, neoResponse, req.params.id]
    );

    return res.json({
      ok: true,
      status: "cancelled",
      payment: updated.rows[0],
      neo_response: neoResponse
    });
  } catch (error) {
    console.error("cancelPayment:", error.message);
    return res.status(500).json({
      ok: false,
      message: "Error anulando pago"
    });
  }
};

exports.reversePayment = async (req, res) => {
  try {
    const { card_number, expiration_date, cvv } = req.body || {};

    if (!card_number || !expiration_date || !cvv) {
      return res.status(400).json({
        ok: false,
        message: "Datos de tarjeta requeridos para reversa"
      });
    }

    const payment = (
      await pool.query(`SELECT * FROM payments WHERE id = $1`, [req.params.id])
    ).rows[0];

    if (!payment) {
      return res.status(404).json({
        ok: false,
        message: "Pago no encontrado"
      });
    }

    if (payment.status !== "approved" && payment.status !== "timeout") {
      return res.status(400).json({
        ok: false,
        message: "Solo se pueden reversar pagos aprobados o en timeout"
      });
    }

    const payload = await buildBasePayload();
    payload.MessageTypeId = "0400";
    payload.ProcessingCode = "000000";
    payload.SystemsTraceNo = payment.audit_number || payload.SystemsTraceNo;
    payload.Card.Type = getCardType(card_number);
    payload.Card.PrimaryAcctNum = card_number;
    payload.Card.DateExpiration = normalizeExpirationDate(expiration_date);
    payload.Card.Cvv2 = cvv;
    payload.Amount.AmountTrans = formatAmount(payment.amount);

    const shopperIP = req.ip || req.headers["x-forwarded-for"] || "127.0.0.1";
    const neoResponse = await neonetService.sendTransaction(payload, shopperIP);

    if (!isApproved(neoResponse.ResponseCode)) {
      return res.status(400).json({
        ok: false,
        message: "Reversa rechazada",
        neo_response: neoResponse
      });
    }

    const updated = await pool.query(
      `UPDATE payments
       SET status = 'reversed',
           response_code = $1,
           raw_response = $2,
           updated_at = NOW()
       WHERE id = $3
       RETURNING *`,
      [neoResponse.ResponseCode, neoResponse, req.params.id]
    );

    return res.json({
      ok: true,
      status: "reversed",
      payment: updated.rows[0],
      neo_response: neoResponse
    });
  } catch (error) {
    console.error("reversePayment:", error.message);
    return res.status(500).json({
      ok: false,
      message: error.message || "Error ejecutando reversa",
      detail: error.data || null
    });
  }
};

exports.getVoucher = async (req, res) => {
  try {
    const payment = (
      await pool.query(`SELECT * FROM payments WHERE id = $1`, [req.params.id])
    ).rows[0];

    if (!payment) {
      return res.status(404).json({
        ok: false,
        message: "Pago no encontrado"
      });
    }

    return res.json({
      ok: true,
      voucher: buildVoucher(payment)
    });
  } catch (error) {
    console.error("getVoucher:", error.message);
    return res.status(500).json({
      ok: false,
      message: "Error obteniendo voucher"
    });
  }
};
