// Vercel Serverless Function: /api/parse-stock
// Tugas: Menerima 1-4 screenshot Stockbit (base64), mengirim ke Gemini Vision
// dengan Structured JSON Output + fallback model + retry singkat saat 503/429.

const DEFAULT_MODELS = [
  process.env.GEMINI_MODEL,
  'gemini-3.8-flash',
  'gemini-3.5-flash',
  'gemini-2.5-flash'
].filter(Boolean);

function stripBase64Prefix(raw = '') {
  return String(raw).replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, '').trim();
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Gunakan metode POST.' });
  }

  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) {
    return res.status(500).json({
      error: 'GEMINI_API_KEY belum diatur di Environment Variables Vercel.'
    });
  }

  try {
    const { images } = req.body || {};
    if (!Array.isArray(images) || images.length === 0) {
      return res.status(400).json({ error: 'Tidak ada gambar yang dikirim.' });
    }

    if (images.length > 4) {
      return res.status(400).json({ error: 'Maksimal 4 screenshot per sekali analisa.' });
    }

    const parts = [
      {
        text: `Kamu adalah parser data saham BEI khusus strategi BSJP (Beli Sore - Jual Pagi) dari screenshot aplikasi Stockbit.
ATURAN KETAT:
1. Jika gambar BUKAN screenshot aplikasi saham/Stockbit, isi "is_stockbit": false dan jelaskan di "notes".
2. Baca angka secara presisi. Jangan mengarang angka yang tidak terlihat; isi null jika tidak terlihat atau buram.
3. Periksa TANGGAL pada setiap tab (Trade Flow, Broker Summary, Foreign Flow, Orderbook). Jika berbeda tanggal, catat di "date_mismatch": true dan tulis perbedaannya di "notes".
4. Kembalikan HANYA JSON valid sesuai skema.`
      }
    ];

    for (const img of images) {
      const mimeType = img?.mimeType || 'image/jpeg';
      const base64Data = stripBase64Prefix(img?.data || '');
      if (!base64Data) continue;

      parts.push({
        inline_data: {
          mime_type: mimeType,
          data: base64Data
        }
      });
    }

    if (parts.length === 1) {
      return res.status(400).json({ error: 'Data base64 gambar kosong atau tidak valid.' });
    }

    const responseSchema = {
      type: 'OBJECT',
      properties: {
        is_stockbit: { type: 'BOOLEAN' },
        ticker: { type: 'STRING', nullable: true },
        jam_wib: { type: 'STRING', nullable: true },
        data_date: { type: 'STRING', nullable: true },
        broker_date: { type: 'STRING', nullable: true },
        date_mismatch: { type: 'BOOLEAN' },
        last_price: { type: 'NUMBER', nullable: true },
        prev_close: { type: 'NUMBER', nullable: true },
        avg_price: { type: 'NUMBER', nullable: true },
        open_price: { type: 'NUMBER', nullable: true },
        high_price: { type: 'NUMBER', nullable: true },
        low_price: { type: 'NUMBER', nullable: true },
        ara: { type: 'NUMBER', nullable: true },
        arb: { type: 'NUMBER', nullable: true },
        ma5: { type: 'NUMBER', nullable: true },
        ma10: { type: 'NUMBER', nullable: true },
        ma20: { type: 'NUMBER', nullable: true },
        val_billion: { type: 'NUMBER', nullable: true },
        foreign_net_billion: { type: 'NUMBER', nullable: true },
        total_bid_lot: { type: 'NUMBER', nullable: true },
        total_ask_lot: { type: 'NUMBER', nullable: true },
        top_buyers: { type: 'STRING', nullable: true },
        top_sellers: { type: 'STRING', nullable: true },
        trade_flow_bias: { type: 'STRING', nullable: true },
        bid_offer_status: { type: 'STRING', nullable: true },
        notes: { type: 'STRING', nullable: true }
      },
      required: ['is_stockbit', 'date_mismatch']
    };

    const modelsToTry = [...new Set(DEFAULT_MODELS)];
    let lastFailure = null;
    let result = null;
    let usedModel = null;

    for (const model of modelsToTry) {
      const geminiUrl =
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent` +
        `?key=${encodeURIComponent(apiKey)}`;

      let succeededForModel = false;

      for (let attempt = 0; attempt < 2; attempt++) {
        const geminiResp = await fetch(geminiUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: AbortSignal.timeout(30000),
          body: JSON.stringify({
            contents: [{ parts }],
            generationConfig: {
              temperature: 0.1,
              responseMimeType: 'application/json',
              responseSchema
            }
          })
        });

        const rawBody = await geminiResp.text();

        if (geminiResp.ok) {
          result = JSON.parse(rawBody);
          usedModel = model;
          succeededForModel = true;
          break;
        }

        let googleMsg = rawBody;
        try {
          const errJson = JSON.parse(rawBody);
          googleMsg = errJson?.error?.message || rawBody;
        } catch (_) {
          // biarkan rawBody
        }

        lastFailure = {
          status: geminiResp.status,
          model,
          detail: String(googleMsg).slice(0, 500)
        };

        if ((geminiResp.status === 503 || geminiResp.status === 429) && attempt === 0) {
          await sleep(1200);
          continue;
        }

        break;
      }

      if (succeededForModel) break;
      if (lastFailure?.status === 404 || lastFailure?.status === 503 || lastFailure?.status === 429) {
        continue;
      }
      break;
    }

    if (!result) {
      const status = lastFailure?.status || 502;
      return res.status(status).json({
        error: `Gemini API (${lastFailure?.model || 'unknown'}): ${lastFailure?.detail || 'Gagal menghubungi Gemini API.'}`,
        model: lastFailure?.model,
        detail: lastFailure?.detail
      });
    }

    const rawText = result?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!rawText) {
      return res.status(502).json({
        error: 'Respons Gemini kosong / terblokir filter.',
        model: usedModel
      });
    }

    const parsed = JSON.parse(rawText);
    return res.status(200).json({ ok: true, model: usedModel, data: parsed });
  } catch (err) {
    return res.status(500).json({
      error: `Terjadi kesalahan server: ${err.message}`,
      detail: err.message
    });
  }
}
