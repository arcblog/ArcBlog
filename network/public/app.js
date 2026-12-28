const $ = (selector, root = document) => root.querySelector(selector);
const grid = $('#theme-grid');
const storyGrid = $('#story-grid');
const toast = $('#toast');
let state = {
  themes: [],
  config: { arcblogUrl: 'http://arcblog.localhost:4939/', currency: 'DEMO_CREDIT' },
  selected: null,
  result: null,
  invoice: null,
  content: { items: [], sources: [], fetchedAt: null, transport: null },
};
let toastTimer = 0;

function showToast(message, tone = 'info') {
  clearTimeout(toastTimer);
  toast.textContent = message;
  toast.dataset.tone = tone;
  toast.classList.add('show');
  toastTimer = setTimeout(() => toast.classList.remove('show'), 4200);
}

function adminHeaders(headers = {}) {
  let token = '';
  try {
    token = sessionStorage.getItem('arcblog:network-admin-token') || '';
  } catch {
    /* storage may be unavailable */
  }
  return token ? { ...headers, 'x-arcblog-network-admin-token': token } : headers;
}

function rememberAdminToken(input) {
  try {
    const value = input?.value.trim() || '';
    if (value) sessionStorage.setItem('arcblog:network-admin-token', value);
  } catch {
    /* the user can still submit this request without persistence */
  }
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function kindLabel(kind) {
  return ({ magazine: '杂志', news: '新闻', login: '登录门户', minimal: '极简' })[kind] || kind;
}

function priceLabel(theme) {
  if (theme.price.amount === 0) return '免费';
  return state.config.payment?.enabled ? `${theme.price.amount} ${state.config.payment.symbol}` : `${theme.price.amount} 演示点`;
}

function dateLabel(value) {
  const date = new Date(value);
  if (!value || Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: 'short', day: 'numeric' }).format(date);
}

function openDialog(id) {
  const dialog = document.getElementById(id);
  if (dialog && !dialog.open) dialog.showModal();
}

function closeDialog(id) {
  const dialog = document.getElementById(id);
  if (dialog && dialog.open) dialog.close();
}

function openPreview(theme) {
  $('#preview-title').textContent = theme.name;
  $('#preview-frame').src = theme.previewUrl;
  openDialog('preview-dialog');
}

async function copyText(text, label) {
  try {
    await navigator.clipboard.writeText(text);
    showToast(`${label}已复制`, 'success');
  } catch {
    showToast('浏览器没有授予剪贴板权限，请手动选择文本复制', 'error');
  }
}

function selectTheme(theme) {
  state.selected = theme;
  const holder = $('#buy-theme');
  holder.textContent = '';
  holder.append(el('span', 'selected-kind', kindLabel(theme.kind)), el('strong', '', theme.name));
  holder.append(el('span', 'selected-price', priceLabel(theme)));
  $('#buy-step').hidden = false;
  $('#payment-step').hidden = true;
  $('#install-step').hidden = true;
  $('#payer-address-field').hidden = !state.config.payment?.enabled;
  $('#buy-submit').textContent = state.config.payment?.enabled ? '生成付款单' : '确认购买并生成安装链接';
  state.invoice = null;
  openDialog('buy-dialog');
}

function showInstallResult(theme, data) {
  state.result = data;
  $('#buy-step').hidden = true;
  $('#payment-step').hidden = true;
  $('#install-step').hidden = false;
  $('#install-summary').textContent = `${theme.name} · ${theme.version} · 订单 ${data.order.id}`;
  $('#install-link').value = data.installLink;
  $('#install-page-link').href = data.installPage;
  $('#install-command').textContent = `cd /path/to/ArcBlog && npm run themes:install -- --link '${data.installLink}' --activate --instance <your-instance>`;
  $('#open-arcblog').href = state.config.arcblogUrl;
}

function showPaymentStep(invoice) {
  state.invoice = invoice;
  const theme = state.selected;
  const holder = $('#payment-theme');
  holder.textContent = '';
  holder.append(el('span', 'selected-kind', kindLabel(theme.kind)), el('strong', '', theme.name));
  holder.append(el('span', 'selected-price', invoice.amountDisplay));
  $('#payment-amount').textContent = invoice.amountDisplay;
  $('#payment-network').textContent = invoice.network;
  $('#payment-token').textContent = invoice.tokenId;
  $('#payment-receiver').textContent = invoice.receiver;
  $('#payment-invoice-id').textContent = invoice.id;
  $('#payment-expires').textContent = new Date(invoice.expiresAt).toLocaleString('zh-CN');
  $('#payment-txhash').value = '';
  $('#buy-step').hidden = true;
  $('#install-step').hidden = true;
  $('#payment-step').hidden = false;
}

async function purchase() {
  const theme = state.selected;
  if (!theme) return;
  $('#buy-submit').disabled = true;
  try {
    const paymentEnabled = Boolean(state.config.payment?.enabled);
    const res = await fetch(paymentEnabled ? '/api/payment-invoices' : '/api/purchases', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        themeId: theme.id,
        version: theme.version,
        buyerDid: $('#buyer-did').value.trim(),
        ...(paymentEnabled ? { payerAddress: $('#payer-address').value.trim() } : {}),
      }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '购买失败');
    if (paymentEnabled) {
      showPaymentStep(data.invoice);
      showToast('付款单已生成；付款并填入交易哈希后才能获得安装意图', 'success');
    } else {
      showInstallResult(theme, data);
      showToast('安装意图已生成；还没有写入任何站点', 'success');
    }
  } catch (error) {
    showToast(error.message, 'error');
  } finally {
    $('#buy-submit').disabled = false;
  }
}

async function confirmPayment() {
  const invoice = state.invoice;
  const theme = state.selected;
  if (!invoice || !theme) return;
  const button = $('#payment-confirm');
  const txHash = $('#payment-txhash').value.trim();
  if (!txHash) {
    showToast('请填写链上交易哈希', 'error');
    return;
  }
  button.disabled = true;
  try {
    const res = await fetch(`/api/payment-invoices/${encodeURIComponent(invoice.id)}/confirm`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ txHash }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '付款验证失败');
    showInstallResult(theme, data);
    showToast('链上付款验证成功；安装意图已生成', 'success');
  } catch (error) {
    showToast(error.message, 'error');
  } finally {
    button.disabled = false;
  }
}

function renderCards() {
  grid.textContent = '';
  if (!state.themes.length) {
    $('#empty-state').hidden = false;
    $('#catalog-note').textContent = '0 个主题';
    return;
  }
  $('#empty-state').hidden = true;
  $('#catalog-note').textContent = `${state.themes.length} 个主题 · 每份都可预览`;
  for (const theme of state.themes) {
    const article = el('article', 'theme-card');
    article.style.setProperty('--card-bg', theme.tokens?.light?.['--color-bg'] || '#f4efe6');
    article.style.setProperty('--card-accent', theme.tokens?.light?.['--color-accent'] || '#1b5962');
    article.style.setProperty('--card-text', theme.tokens?.light?.['--color-text'] || '#19212a');
    const cover = el('div', 'theme-cover');
    cover.append(el('span', 'theme-kind', kindLabel(theme.kind)));
    cover.append(el('span', 'theme-index', theme.version));
    const mark = el('strong', '', theme.name.split(' · ')[0]);
    cover.append(mark);
    cover.append(el('div', 'theme-swatches'));
    for (const token of ['--color-bg', '--color-accent', '--color-text', '--color-surface']) {
      const swatch = el('span', 'swatch');
      swatch.style.background = theme.tokens?.light?.[token] || 'transparent';
      cover.append(swatch);
    }
    const body = el('div', 'theme-body');
    const top = el('div', 'theme-topline');
    top.append(el('h3', '', theme.name));
    top.append(el('span', 'theme-price', priceLabel(theme)));
    body.append(top);
    body.append(el('p', 'theme-desc', theme.description));
    body.append(el('p', 'theme-meta', `${theme.author?.name || theme.sellerName || 'Unknown'} · ${theme.license || 'UNLICENSED'} · ${theme.bytes ? `${Math.ceil(theme.bytes / 1024)} KB` : ''}`));
    const actions = el('div', 'theme-actions');
    const preview = el('button', 'button quiet small', '预览');
    preview.type = 'button';
    preview.addEventListener('click', () => openPreview(theme));
    const choose = el('button', 'button primary small', theme.price.amount === 0 ? '免费获取' : '购买并安装');
    choose.type = 'button';
    choose.addEventListener('click', () => selectTheme(theme));
    actions.append(preview, choose);
    body.append(actions);
    article.append(cover, body);
    grid.append(article);
  }
}

function renderSourceBand() {
  const band = $('#source-band');
  band.textContent = '';
  if (!state.content.sources.length) {
    band.hidden = true;
    return;
  }
  band.hidden = false;
  for (const source of state.content.sources) {
    const chip = el('span', 'source-chip');
    chip.dataset.state = source.status;
    chip.append(el('i', 'source-dot'));
    chip.append(el('strong', '', source.label));
    chip.append(el('span', '', source.status === 'ok' ? `${source.count} 篇公开文章 · AFS 可读` : `读取失败 · ${source.error || '请检查地址与权限'}`));
    band.append(chip);
  }
}

function renderStories() {
  storyGrid.textContent = '';
  const items = state.content.items || [];
  $('#story-empty').hidden = items.length > 0;
  $('#story-empty').textContent = state.content.sources.length
    ? '内容源已接入，但暂时没有可读取的已发布文章。'
    : '还没有接入内容源。点击「接入 ArcBlog」，填入一个公开的 ArcBlog 地址。';
  for (const story of items) {
    const card = el('article', 'story-card');
    const meta = el('div', 'story-meta');
    meta.append(el('span', 'story-source', story.sourceLabel));
    if (story.category) meta.append(el('span', 'story-category', story.category));
    const date = dateLabel(story.publishedAt);
    if (date) meta.append(el('span', 'story-date', date));
    const link = el('a', 'story-title', story.title);
    link.href = story.url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    card.append(meta, link);
    if (story.excerpt) card.append(el('p', 'story-excerpt', story.excerpt));
    const footer = el('div', 'story-footer');
    footer.append(el('span', 'story-author', story.author?.name || 'ArcBlog author'));
    const cta = el('a', 'story-link', '去 ArcBlog 阅读 ↗');
    cta.href = story.url;
    cta.target = '_blank';
    cta.rel = 'noopener noreferrer';
    footer.append(cta);
    card.append(footer);
    storyGrid.append(card);
  }
  renderSourceBand();
  renderSourceList();
}

function renderSourceList() {
  const holder = $('#source-list');
  if (!holder) return;
  holder.textContent = '';
  if (!state.content.sources.length) {
    holder.append(el('p', 'fine-print', '还没有内容源。'));
    return;
  }
  for (const source of state.content.sources) {
    const row = el('div', 'source-row');
    const info = el('div', 'source-row-info');
    info.append(el('strong', '', source.label), el('span', '', `${source.baseUrl} · blocklet ${source.blocklet}`));
    if (source.publicUrl && source.publicUrl !== source.baseUrl) info.append(el('span', '', `阅读地址 ${source.publicUrl}`));
    if (source.status === 'error') info.append(el('em', '', source.error || '读取失败'));
    const remove = el('button', 'button quiet small', '移除');
    remove.type = 'button';
    remove.addEventListener('click', () => removeSource(source));
    row.append(info, remove);
    holder.append(row);
  }
}

async function loadContent(refresh = false) {
  try {
    const response = await fetch(`/api/content${refresh ? '?refresh=1' : ''}`);
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || '无法读取 ArcBlog 内容');
    state.content = data;
    renderStories();
    if (refresh) showToast(`已刷新 ${data.total} 篇公开文章`, 'success');
  } catch (error) {
    state.content = { ...state.content, items: [], sources: state.content.sources || [] };
    renderStories();
    showToast(error.message, 'error');
  }
}

async function removeSource(source) {
  try {
    const response = await fetch(`/api/sources/${encodeURIComponent(source.id)}`, { method: 'DELETE', headers: adminHeaders() });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || '移除失败');
    showToast(`已移除内容源 ${source.label}`, 'success');
    await loadContent(true);
  } catch (error) {
    showToast(error.message, 'error');
  }
}

async function connectSource(event) {
  event.preventDefault();
  const button = $('#source-submit');
  button.disabled = true;
  try {
    rememberAdminToken($('#source-admin-token'));
    const response = await fetch('/api/sources', {
      method: 'POST',
      headers: adminHeaders({ 'content-type': 'application/json' }),
      body: JSON.stringify({
        id: $('#source-id').value.trim(),
        label: $('#source-label').value.trim(),
        baseUrl: $('#source-url').value.trim(),
        publicUrl: $('#source-public-url').value.trim() || undefined,
        blocklet: $('#source-blocklet').value.trim(),
      }),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || '接入失败');
    closeDialog('source-dialog');
    showToast(`已接入 ${data.source.label}，正在读取公开文章`, 'success');
    await loadContent(true);
  } catch (error) {
    showToast(error.message, 'error');
  } finally {
    button.disabled = false;
  }
}

async function loadCatalog() {
  try {
    const [themesResponse, configResponse] = await Promise.all([fetch('/api/catalog'), fetch('/api/config')]);
    if (!themesResponse.ok || !configResponse.ok) throw new Error('无法读取市场目录');
    state.themes = (await themesResponse.json()).themes;
    state.config = await configResponse.json();
    $('#payer-address-field').hidden = !state.config.payment?.enabled;
    $('#buy-submit').textContent = state.config.payment?.enabled ? '生成付款单' : '确认购买并生成安装链接';
    renderCards();
  } catch (error) {
    $('#catalog-note').textContent = '目录暂不可用';
    showToast(error.message, 'error');
  }
}

function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const bytes = new Uint8Array(reader.result);
      let binary = '';
      const chunk = 0x8000;
      for (let i = 0; i < bytes.length; i += chunk) binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
      resolve(btoa(binary));
    };
    reader.onerror = () => reject(new Error('无法读取文件'));
    reader.readAsArrayBuffer(file);
  });
}

async function uploadTheme(event) {
  event.preventDefault();
  const file = $('#theme-file').files[0];
  if (!file) return;
  const button = $('#upload-submit');
  button.disabled = true;
  try {
    rememberAdminToken($('#upload-admin-token'));
    const contentBase64 = await fileToBase64(file);
    const response = await fetch('/api/uploads', {
      method: 'POST',
      headers: adminHeaders({ 'content-type': 'application/json' }),
      body: JSON.stringify({
        filename: file.name,
        contentBase64,
        priceAmount: Number($('#theme-price').value || 0),
        sellerName: $('#theme-seller').value.trim(),
      }),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || '上架失败');
    closeDialog('upload-dialog');
    $('#upload-form').reset();
    showToast(`已发布 ${data.theme.name} · ${data.theme.version}`, 'success');
    await loadCatalog();
  } catch (error) {
    showToast(error.message, 'error');
  } finally {
    button.disabled = false;
  }
}

for (const button of document.querySelectorAll('[data-close]')) {
  button.addEventListener('click', () => closeDialog(button.dataset.close));
}
for (const dialog of document.querySelectorAll('dialog')) {
  dialog.addEventListener('click', (event) => {
    const box = dialog.getBoundingClientRect();
    const outside = event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom;
    if (outside) dialog.close();
  });
}
$('#open-upload').addEventListener('click', () => openDialog('upload-dialog'));
$('#hero-upload').addEventListener('click', () => openDialog('upload-dialog'));
$('#open-source').addEventListener('click', () => { renderSourceList(); openDialog('source-dialog'); });
$('#refresh-content').addEventListener('click', () => loadContent(true));
$('#buy-submit').addEventListener('click', purchase);
$('#payment-confirm').addEventListener('click', confirmPayment);
$('#payment-back').addEventListener('click', () => {
  $('#payment-step').hidden = true;
  $('#buy-step').hidden = false;
  state.invoice = null;
});
$('#upload-form').addEventListener('submit', uploadTheme);
$('#source-form').addEventListener('submit', connectSource);
$('#copy-link').addEventListener('click', () => copyText($('#install-link').value, '安装链接'));
$('#copy-command').addEventListener('click', () => copyText($('#install-command').textContent, '命令'));

try {
  const token = sessionStorage.getItem('arcblog:network-admin-token') || '';
  for (const id of ['#upload-admin-token', '#source-admin-token']) {
    const input = $(id);
    if (input && token) input.value = token;
  }
} catch {
  /* storage is optional */
}
loadCatalog();
loadContent();
