function getBody(req) {
  return new Promise((resolve) => {
    if (req.body && typeof req.body === "object") {
      return resolve(req.body);
    }

    if (typeof req.body === "string") {
      try {
        return resolve(JSON.parse(req.body || "{}"));
      } catch {
        return resolve({});
      }
    }

    let data = "";

    req.on("data", (chunk) => {
      data += chunk;
    });

    req.on("end", () => {
      try {
        resolve(JSON.parse(data || "{}"));
      } catch {
        resolve({});
      }
    });
  });
}

function formatDateTime(isoString) {
  try {
    return new Intl.DateTimeFormat("en-GB", {
      dateStyle: "long",
      timeStyle: "short",
      timeZone: process.env.OWNER_TIMEZONE || "UTC",
    }).format(new Date(isoString));
  } catch {
    return isoString;
  }
}

async function sendEmailNotification(text) {
  const apiKey = process.env.RESEND_API_KEY;
  const ownerEmail = process.env.OWNER_EMAIL;

  if (!apiKey || !ownerEmail) {
    console.log("Email not configured.");
    return;
  }

  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: process.env.EMAIL_FROM || "Booking App <onboarding@resend.dev>",
      to: [ownerEmail],
      subject: "New Booking Request",
      text,
    }),
  });

  if (!response.ok) {
    throw new Error(await response.text());
  }
}

async function sendWhatsAppNotification(text) {
  const accountSid = process.env.TWILIO_ACCOUNT_SID;
  const authToken = process.env.TWILIO_AUTH_TOKEN;
  const from = process.env.TWILIO_WHATSAPP_FROM;
  const to = process.env.OWNER_WHATSAPP_NUMBER;

  if (!accountSid || !authToken || !from || !to) {
    console.log("WhatsApp not configured.");
    return;
  }

  const normalizeWhatsApp = (value) =>
    value.startsWith("whatsapp:") ? value : `whatsapp:${value}`;

  const body = new URLSearchParams({
    From: normalizeWhatsApp(from),
    To: normalizeWhatsApp(to),
    Body: text,
  });

  const response = await fetch(
    `https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages.json`,
    {
      method: "POST",
      headers: {
        Authorization:
          "Basic " + Buffer.from(`${accountSid}:${authToken}`).toString("base64"),
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body,
    }
  );

  if (!response.ok) {
    throw new Error(await response.text());
  }
}

module.exports = async (req, res) => {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed." });
  }

  const body = await getBody(req);

  const {
    clientName,
    clientEmail,
    clientPhone,
    reason,
    website,
    startsAt,
    endsAt,
  } = body;

  if (website) {
    return res.status(400).json({ error: "Invalid request." });
  }

  if (!clientName || !clientEmail || !startsAt || !endsAt) {
    return res.status(400).json({ error: "Missing required fields." });
  }

  const startDate = new Date(startsAt);
  const endDate = new Date(endsAt);

  if (isNaN(startDate.getTime()) || isNaN(endDate.getTime())) {
    return res.status(400).json({ error: "Invalid date or time." });
  }

  if (startDate <= new Date()) {
    return res.status(400).json({ error: "Please choose a future time." });
  }

  const supabaseUrl = process.env.SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!supabaseUrl || !serviceKey) {
    return res.status(500).json({ error: "Server is not configured." });
  }

  const supabaseHeaders = {
    apikey: serviceKey,
    Authorization: `Bearer ${serviceKey}`,
  };

  try {
    const overlapParams = new URLSearchParams({
      select: "id",
      starts_at: `lt.${endsAt}`,
      ends_at: `gt.${startsAt}`,
      status: "in.(PENDING,CONFIRMED)",
      limit: "1",
    });

    const overlapResponse = await fetch(
      `${supabaseUrl}/rest/v1/bookings?${overlapParams}`,
      {
        headers: supabaseHeaders,
      }
    );

    if (!overlapResponse.ok) {
      throw new Error(await overlapResponse.text());
    }

    const overlappingBookings = await overlapResponse.json();

    if (overlappingBookings.length > 0) {
      return res.status(409).json({
        error: "That time slot is no longer available.",
      });
    }

    const insertResponse = await fetch(`${supabaseUrl}/rest/v1/bookings`, {
      method: "POST",
      headers: {
        ...supabaseHeaders,
        "Content-Type": "application/json",
        Prefer: "return=representation",
      },
      body: JSON.stringify([
        {
          client_name: clientName,
          client_email: clientEmail,
          client_phone: clientPhone || null,
          starts_at: startsAt,
          ends_at: endsAt,
          reason: reason || null,
          status: "PENDING",
        },
      ]),
    });

    const inserted = await insertResponse.json();

    if (!insertResponse.ok) {
      throw new Error(JSON.stringify(inserted));
    }

    const notificationText = `New booking request:

Name: ${clientName}
Email: ${clientEmail}
Phone: ${clientPhone || "-"}
Starts: ${formatDateTime(startsAt)}
Ends: ${formatDateTime(endsAt)}
Reason: ${reason || "-"}
Status: PENDING`;

    try {
      await sendEmailNotification(notificationText);
    } catch (emailError) {
      console.error("Email notification failed:", emailError);
    }

    try {
      await sendWhatsAppNotification(notificationText);
    } catch (whatsappError) {
      console.error("WhatsApp notification failed:", whatsappError);
    }

    return res.status(200).json({
      success: true,
      message: "Booking request submitted. You will receive confirmation.",
    });
  } catch (error) {
    console.error(error);

    return res.status(500).json({
      error: "Something went wrong. Please try again.",
    });
  }
};
