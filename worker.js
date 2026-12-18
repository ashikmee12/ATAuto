export default {
  async fetch(request, env, ctx) {
    // Only accept POST requests from Telegram Webhook
    if (request.method !== 'POST') {
      return new Response('Anime Automation Worker is running!', { status: 200 });
    }

    try {
      const update = await request.json();
      const message = update.message || update.edited_message;

      if (!message || !message.text) {
        return new Response('OK', { status: 200 });
      }

      const chatId = message.chat.id;
      const userId = String(message.from.id);
      const text = message.text.trim();

      // 1. Security Check: Verify ADMIN_ID
      if (userId !== String(env.ADMIN_ID)) {
        await sendTelegramMessage(env.BOT_TOKEN, chatId, '⛔ Unauthorized access!');
        return new Response('OK', { status: 200 });
      }

      // 2. Validate Input Format: "Anime Post Title | https://t.me/..."
      if (!text.includes('|')) {
        await sendTelegramMessage(
          env.BOT_TOKEN,
          chatId,
          '⚠️ Invalid format!\nPlease send like this:\n<code>Anime Post Title | https://t.me/my_download_bot_link</code>',
          'HTML'
        );
        return new Response('OK', { status: 200 });
      }

      const parts = text.split('|');
      const postTitle = parts[0].trim();
      const downloadLink = parts.slice(1).join('|').trim();

      if (!postTitle || !downloadLink.startsWith('http')) {
        await sendTelegramMessage(
          env.BOT_TOKEN,
          chatId,
          '⚠️ Please provide both a valid Title and a valid Link starting with http/https.'
        );
        return new Response('OK', { status: 200 });
      }

      // Process in background so Telegram doesn't timeout/retry
      ctx.waitUntil(processAnimePost(env, chatId, postTitle, downloadLink));

      return new Response('OK', { status: 200 });
    } catch (err) {
      return new Response('Error handled', { status: 200 });
    }
  },
};

async function processAnimePost(env, chatId, postTitle, downloadLink) {
  try {
    await sendTelegramMessage(
      env.BOT_TOKEN,
      chatId,
      `⏳ Fetching details for: <b>${escapeHtml(postTitle)}</b>...`,
      'HTML'
    );

    // Clean search query (remove common tags like Season/Episode/Dual Audio for better AniList match)
    const searchQuery = cleanAnimeTitle(postTitle);

    // 3. Fetch Anime Metadata from AniList GraphQL API
    const anime = await fetchAniListData(searchQuery);
    if (!anime) {
      throw new Error(`Could not find "${searchQuery}" on AniList. Try a cleaner anime name before the | symbol.`);
    }

    const imageUrl = anime.bannerImage || (anime.coverImage && anime.coverImage.extraLarge) || '';
    const rawDescription = (anime.description || '').replace(/<[^>]*>/g, ''); // Strip HTML tags
    const genres = Array.isArray(anime.genres) ? anime.genres : [];
    const labels = Array.from(new Set(['Anime', ...genres]));

    // 4. Generate Synopsis via Google Gemini API
    const synopsis = await generateGeminiSynopsis(
      env.GEMINI_API_KEY,
      anime.title.english || anime.title.romaji || postTitle,
      rawDescription
    );

    // 5. Build Responsive Blogger HTML with Custom Download Button
    const htmlContent = buildBloggerHTML(postTitle, imageUrl, synopsis, downloadLink);

    // 6. Get Google OAuth Access Token & Publish to Blogger
    const accessToken = await getGoogleAccessToken(env.CLIENT_ID, env.CLIENT_SECRET, env.REFRESH_TOKEN);
    const blogPost = await publishToBlogger(env.BLOG_ID, accessToken, postTitle, htmlContent, labels);
    const liveUrl = blogPost.url;

    // 7. Auto-Post to Public Telegram Channel
    await postToTelegramChannel(env.BOT_TOKEN, env.CHANNEL_ID, imageUrl, postTitle, synopsis, liveUrl);

    // 8. Confirmation Reply to Admin
    await sendTelegramMessage(
      env.BOT_TOKEN,
      chatId,
      `✅ <b>Published Successfully!</b>\n\n<b>Title:</b> ${escapeHtml(postTitle)}\n<b>Labels:</b> ${escapeHtml(labels.join(', '))}\n<b>Live Link:</b> ${liveUrl}`,
      'HTML'
    );
  } catch (error) {
    await sendTelegramMessage(
      env.BOT_TOKEN,
      chatId,
      `❌ <b>Error occurred:</b>\n<code>${escapeHtml(error.message)}</code>`,
      'HTML'
    );
  }
}

// Helper: Clean title for better AniList matching
function cleanAnimeTitle(title) {
  return title
    .replace(/\[.*?\]|\(.*?\)/g, '')
    .replace(/\b(season\s*\d+|s\d+|episode\s*\d+|ep\s*\d+|batch|dual audio|hindi|sub|dub|eng|480p|720p|1080p|4k|x264|x265|hevc|bluray|web-dl|download)\b/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// Helper: Fetch from AniList GraphQL API
async function fetchAniListData(searchTerm) {
  const query = `
    query ($search: String) {
      Media (search: $search, type: ANIME) {
        title {
          romaji
          english
        }
        bannerImage
        coverImage {
          extraLarge
        }
        description(asHtml: false)
        genres
      }
    }
  `;

  const response = await fetch('https://graphql.anilist.co', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
    body: JSON.stringify({ query, variables: { search: searchTerm } }),
  });

  if (!response.ok) return null;
  const data = await response.json();
  return data?.data?.Media || null;
}

// Helper: Generate Synopsis using Google Gemini API
async function generateGeminiSynopsis(apiKey, animeName, rawDescription) {
  const prompt = `Write a short, engaging, spoiler-free synopsis (strictly 3-4 lines, plain text, no markdown, no asterisks, no quotes) in English for the anime "${animeName}". Base it on this description:\n\n${rawDescription}`;

  const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${apiKey}`;
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
    }),
  });

  if (!response.ok) {
    return rawDescription.slice(0, 320).trim() + '...';
  }

  const data = await response.json();
  const generatedText = data?.candidates?.[0]?.content?.parts?.[0]?.text;
  return generatedText ? generatedText.trim() : rawDescription.slice(0, 320).trim() + '...';
}

// Helper: Build Clean, Responsive Blogger HTML
function buildBloggerHTML(title, imageUrl, synopsis, downloadLink) {
  const imgBlock = imageUrl
    ? `<div style="text-align: center; margin-bottom: 20px;">
  <img src="${imageUrl}" alt="${escapeHtml(title)}" style="width: 100%; max-width: 100%; height: auto; border-radius: 10px; box-shadow: 0 6px 20px rgba(0,0,0,0.12);" />
</div>`
    : '';

  return `${imgBlock}
<p style="font-family: system-ui, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif; font-size: 16px; line-height: 1.7; color: #333333; margin: 16px 0 24px 0; text-align: left;">
  ${escapeHtml(synopsis)}
</p>

<!-- Download Button Start -->
<div style="text-align: center; margin: 28px 0;">
  <style>
    .download-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 0.7rem;
      padding: 0.75rem 1.8rem;
      font-family: system-ui, -apple-system, "Segoe UI", Roboto, Arial, sans-serif;
      font-size: 1.05rem;
      font-weight: 600;
      text-decoration: none;
      border-radius: 12px;
      cursor: pointer;
      user-select: none;
      transition: transform .12s ease, box-shadow .12s ease, opacity .12s ease;
      box-shadow: 0 6px 18px rgba(25,25,35,0.15);
      background: linear-gradient(90deg, #4f46e5, #06b6d4);
      color: #ffffff !important;
    }
    .download-btn:hover {
      transform: translateY(-3px);
      box-shadow: 0 12px 30px rgba(25,25,35,0.22);
    }
    .download-btn:active { transform: translateY(-1px); }
    .db-spinner {
      width: 1rem;
      height: 1rem;
      border-radius: 50%;
      border: 2px solid rgba(255,255,255,0.28);
      border-top-color: white;
      animation: dbspin 0.8s linear infinite;
      display: none;
    }
    .db-loading .db-spinner { display: inline-block; }
    @keyframes dbspin { to { transform: rotate(360deg); } }
  </style>

  <a class="download-btn" href="${downloadLink}" target="_blank" rel="noopener noreferrer">
    <span class="db-text">Download Now</span>
    <span class="db-spinner"></span>
  </a>

  <script>
    (function() {
      document.addEventListener('click', function (e) {
        const btn = e.target.closest('.download-btn');
        if (!btn) return;
        e.preventDefault();
        if (btn.classList.contains('db-loading')) return;
        btn.classList.add('db-loading');
        const textEl = btn.querySelector('.db-text');
        const originalText = textEl.textContent;
        textEl.textContent = 'Preparing...';
        const href = btn.getAttribute('href');
        setTimeout(() => {
          window.open(href, '_blank', 'noopener,noreferrer');
          btn.classList.remove('db-loading');
          textEl.textContent = originalText;
        }, 700);
      });
    })();
  </script>
</div>
<!-- Download Button End -->`;
}

// Helper: Refresh Google OAuth2 Access Token
async function getGoogleAccessToken(clientId, clientSecret, refreshToken) {
  const params = {
    client_id: clientId,
    refresh_token: refreshToken,
    grant_type: 'refresh_token',
  };
  if (clientSecret) {
    params.client_secret = clientSecret;
  }

  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params),
  });

  const data = await response.json();
  if (!response.ok || !data.access_token) {
    throw new Error('Failed to refresh Google OAuth token: ' + (data.error_description || data.error || 'Unknown error'));
  }
  return data.access_token;
}

// Helper: Publish Post to Blogger API v3
async function publishToBlogger(blogId, accessToken, title, content, labels) {
  const response = await fetch(`https://www.googleapis.com/blogger/v3/blogs/${blogId}/posts/`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      kind: 'blogger#post',
      blog: { id: blogId },
      title: title,
      content: content,
      labels: labels,
    }),
  });

  const data = await response.json();
  if (!response.ok || !data.url) {
    throw new Error('Blogger publish failed: ' + (data?.error?.message || JSON.stringify(data)));
  }
  return data;
}

// Helper: Post Photo + Caption + Inline Button to Telegram Channel
async function postToTelegramChannel(botToken, channelId, imageUrl, title, synopsis, liveUrl) {
  const caption = `<b>${escapeHtml(title)}</b>\n\n${escapeHtml(synopsis)}`;
  const replyMarkup = {
    inline_keyboard: [[{ text: '📥 Download Now', url: liveUrl }]],
  };

  const payload = imageUrl
    ? {
        chat_id: channelId,
        photo: imageUrl,
        caption: caption.slice(0, 1024),
        parse_mode: 'HTML',
        reply_markup: replyMarkup,
      }
    : {
        chat_id: channelId,
        text: caption,
        parse_mode: 'HTML',
        reply_markup: replyMarkup,
      };

  const endpoint = imageUrl ? 'sendPhoto' : 'sendMessage';
  const response = await fetch(`https://api.telegram.org/bot${botToken}/${endpoint}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    const errData = await response.json();
    throw new Error('Telegram channel post failed: ' + (errData.description || 'Check CHANNEL_ID & Bot Admin rights'));
  }
}

// Helper: Send message to Private Admin Bot
async function sendTelegramMessage(botToken, chatId, text, parseMode = '') {
  const body = { chat_id: chatId, text: text };
  if (parseMode) body.parse_mode = parseMode;

  await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

// Helper: Escape HTML safely
function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}
