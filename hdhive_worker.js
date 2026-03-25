/**
 * ============================================================
 *  HDHive Bot — Cloudflare Worker 版
 *  ✅ 零依赖，单文件，直接拖拽上传即可部署
 *  ✅ Webhook 模式（Worker 不支持长轮询）
 *
 *  部署后需要执行一次 Webhook 注册（见文件末尾说明）
 * ============================================================
 *
 *  【环境变量配置】在 Worker → Settings → Variables 中添加：
 *    TELEGRAM_BOT_TOKEN  =  你的 Bot Token
 *    HDHIVE_API_KEY      =  你的 HDHive API Key
 *    WEBHOOK_SECRET      =  自定义一个随机字符串（防止伪造请求）
 * ============================================================
 */

// ─────────────────────────────────────────────
//  ① HDHive API 封装
// ─────────────────────────────────────────────

const HDHIVE_BASE = "https://hdhive.com/api/open";

const ERROR_MAP = {
  MISSING_API_KEY:        "❌ 缺少 API Key，请检查配置",
  INVALID_API_KEY:        "❌ API Key 无效，请重新获取",
  DISABLED_API_KEY:       "❌ API Key 已被禁用",
  EXPIRED_API_KEY:        "❌ API Key 已过期，请续期",
  INSUFFICIENT_POINTS:    "❌ 积分不足，请先签到",
  VIP_REQUIRED:           "❌ 此功能仅限 Premium 用户",
  ENDPOINT_DISABLED:      "❌ 该接口当前不可用",
  ENDPOINT_QUOTA_EXCEEDED:"❌ 今日配额已用尽，明日再试",
  RATE_LIMIT_EXCEEDED:    "⏳ 请求过于频繁，请稍后再试",
};

async function hdhiveRequest(apiKey, method, path, body = null) {
  const options = {
    method,
    headers: {
      "X-API-Key": apiKey,
      "Content-Type": "application/json",
    },
  };
  if (body) options.body = JSON.stringify(body);

  const res = await fetch(`${HDHIVE_BASE}${path}`, options);
  const data = await res.json().catch(() => ({
    success: false,
    message: `HTTP ${res.status}`,
  }));

  if (!data.success) {
    data.userMessage =
      ERROR_MAP[data.code] ?? data.description ?? data.message ?? "未知错误";
  }
  return data;
}

function makeAPI(apiKey) {
  return {
    getUser:        ()              => hdhiveRequest(apiKey, "GET",  "/user"),
    checkin:        (lucky = false) => hdhiveRequest(apiKey, "POST", "/checkin", { lucky }),
    searchResource: (tmdbId, type)  => hdhiveRequest(apiKey, "GET",  `/resource?tmdb_id=${tmdbId}&type=${type}`),
    unlockResource: (resourceId)    => hdhiveRequest(apiKey, "POST", "/resource/unlock", { resource_id: resourceId }),
  };
}

// ─────────────────────────────────────────────
//  ② Telegram API 封装（纯 fetch，零依赖）
// ─────────────────────────────────────────────

function makeTG(token) {
  const base = `https://api.telegram.org/bot${token}`;

  async function call(method, body) {
    const res = await fetch(`${base}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return res.json();
  }

  return {
    /** 发送消息（支持 Markdown + 内联按钮） */
    send: (chatId, text, extra = {}) =>
      call("sendMessage", { chat_id: chatId, text, parse_mode: "Markdown", ...extra }),

    /** 编辑消息文字 */
    edit: (chatId, messageId, text, extra = {}) =>
      call("editMessageText", { chat_id: chatId, message_id: messageId, text, parse_mode: "Markdown", ...extra }),

    /** 回应按钮点击（必须调用，否则按钮转圈） */
    answer: (callbackQueryId, text = "") =>
      call("answerCallbackQuery", { callback_query_id: callbackQueryId, text }),
  };
}

/** 构建内联键盘 */
function keyboard(rows) {
  return { reply_markup: { inline_keyboard: rows } };
}
function btn(text, data) {
  return { text, callback_data: data };
}

// ─────────────────────────────────────────────
//  ③ 消息格式化
// ─────────────────────────────────────────────

function fmtUser(d) {
  return (
    `👤 *用户信息*\n\n` +
    `用户名：\`${d.username ?? "N/A"}\`\n` +
    `积　分：\`${d.points ?? 0}\`\n` +
    `VIP：${d.is_premium ? "✅ Premium" : "❌ 普通用户"}\n` +
    `邮　箱：\`${d.email ?? "N/A"}\``
  );
}

function fmtCheckin(d, lucky) {
  const icon = lucky ? "🎲 赌狗签到" : "📅 普通签到";
  return (
    `${icon} 成功！\n\n` +
    `获得积分：\`+${d.points_earned ?? 0}\`\n` +
    `当前总积分：\`${d.total_points ?? 0}\``
  );
}

function fmtResource(d, tmdbId) {
  return (
    `🎬 *资源查询结果*\n\n` +
    `标　题：\`${d.title ?? "N/A"}\`\n` +
    `TMDB ID：\`${d.tmdb_id ?? tmdbId}\`\n` +
    `资源 ID：\`${d.resource_id ?? "N/A"}\`\n` +
    `所需积分：\`${d.points_required ?? 0}\`\n` +
    `已解锁：${d.is_unlocked ? "✅ 是" : "❌ 否"}`
  );
}

// ─────────────────────────────────────────────
//  ④ 主逻辑：处理 Telegram Update
// ─────────────────────────────────────────────

async function handleUpdate(update, tg, api) {
  // ── 处理普通消息（指令）──
  if (update.message) {
    const msg  = update.message;
    const chat = msg.chat.id;
    const text = msg.text ?? "";

    // /start
    if (text.startsWith("/start")) {
      return tg.send(chat,
        "🐝 *HDHive Bot* 已就绪！\n\n请选择功能：",
        keyboard([
          [btn("👤 我的信息", "user_info")],
          [btn("📅 普通签到", "checkin_normal"), btn("🎲 赌狗签到", "checkin_lucky")],
          [btn("🔍 查询资源（输入指令）", "search_prompt")],
        ])
      );
    }

    // /user
    if (text.startsWith("/user")) {
      const r = await api.getUser();
      return tg.send(chat, r.success ? fmtUser(r.data ?? {}) : `❌ ${r.userMessage}`);
    }

    // /checkin [lucky]
    if (text.startsWith("/checkin")) {
      const lucky = text.includes("lucky");
      const r = await api.checkin(lucky);
      return tg.send(chat, r.success ? fmtCheckin(r.data ?? {}, lucky) : `❌ ${r.userMessage}`);
    }

    // /search <tmdb_id> [movie|tv]
    if (text.startsWith("/search")) {
      const parts = text.trim().split(/\s+/);
      if (!parts[1]) {
        return tg.send(chat,
          "用法：`/search <TMDB_ID> [movie|tv]`\n示例：`/search 550 movie`"
        );
      }
      const tmdbId = parts[1];
      const type   = parts[2] ?? "movie";
      const r = await api.searchResource(tmdbId, type);

      if (!r.success) return tg.send(chat, `❌ ${r.userMessage}`);

      const d    = r.data ?? {};
      const body = fmtResource(d, tmdbId);

      // 未解锁时附加解锁按钮
      if (!d.is_unlocked && d.resource_id) {
        return tg.send(chat, body, keyboard([
          [btn(`🔓 消耗 ${d.points_required ?? 0} 积分解锁`, `unlock_${d.resource_id}`)],
        ]));
      }
      return tg.send(chat, body);
    }

    // 未识别指令
    return tg.send(chat, "❓ 未知指令，发送 /start 查看功能菜单");
  }

  // ── 处理按钮回调 ──
  if (update.callback_query) {
    const cq     = update.callback_query;
    const chat   = cq.message.chat.id;
    const msgId  = cq.message.message_id;
    const data   = cq.data;

    await tg.answer(cq.id); // 必须先 answer

    if (data === "user_info") {
      const r = await api.getUser();
      return tg.edit(chat, msgId, r.success ? fmtUser(r.data ?? {}) : `❌ ${r.userMessage}`);
    }

    if (data === "checkin_normal") {
      const r = await api.checkin(false);
      return tg.edit(chat, msgId, r.success ? fmtCheckin(r.data ?? {}, false) : `❌ ${r.userMessage}`);
    }

    if (data === "checkin_lucky") {
      const r = await api.checkin(true);
      return tg.edit(chat, msgId, r.success ? fmtCheckin(r.data ?? {}, true) : `❌ ${r.userMessage}`);
    }

    if (data === "search_prompt") {
      return tg.edit(chat, msgId,
        "请发送指令：\n`/search <TMDB_ID> [movie|tv]`\n\n示例：\n`/search 550 movie`"
      );
    }

    if (data.startsWith("unlock_")) {
      const resourceId = data.slice(7);
      const r = await api.unlockResource(resourceId);
      let txt;
      if (r.success) {
        const d = r.data ?? {};
        txt =
          `🔓 *解锁成功！*\n\n` +
          `资源：\`${d.title ?? resourceId}\`\n` +
          `剩余积分：\`${d.remaining_points ?? 0}\`\n` +
          `下载链接：${d.download_url ?? "请到网站查看"}`;
      } else {
        txt = `❌ ${r.userMessage}`;
      }
      return tg.edit(chat, msgId, txt);
    }
  }
}

// ─────────────────────────────────────────────
//  ⑤ Cloudflare Worker 入口
// ─────────────────────────────────────────────

export default {
  async fetch(request, env) {
    // 只处理 POST 请求
    if (request.method !== "POST") {
      return new Response("HDHive Bot is running ✅", { status: 200 });
    }

    // 校验 Webhook Secret（防伪造）
    const secret = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
    if (env.WEBHOOK_SECRET && secret !== env.WEBHOOK_SECRET) {
      return new Response("Unauthorized", { status: 401 });
    }

    try {
      const update = await request.json();
      const tg  = makeTG(env.TELEGRAM_BOT_TOKEN);
      const api = makeAPI(env.HDHIVE_API_KEY);
      await handleUpdate(update, tg, api);
    } catch (err) {
      console.error("Worker error:", err);
    }

    // 必须返回 200，否则 Telegram 会重试
    return new Response("OK", { status: 200 });
  },
};

/**
 * ============================================================
 *  部署完成后，注册 Webhook（只需执行一次）
 *
 *  将下面的 URL 在浏览器中打开，或用 curl 请求：
 *
 *  https://api.telegram.org/bot<YOUR_BOT_TOKEN>/setWebhook
 *    ?url=https://<你的worker名>.workers.dev
 *    &secret_token=<你设置的 WEBHOOK_SECRET>
 *
 *  示例：
 *  https://api.telegram.org/bot123456:ABC/setWebhook
 *    ?url=https://muddy-queen-06b6.workers.dev
 *    &secret_token=my_secret_123
 *
 *  返回 {"ok":true} 即注册成功
 * ============================================================
 */
