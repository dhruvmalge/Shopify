/**
 * FREE Shopify order-tracking backend (Cloudflare Workers - free plan)
 * ---------------------------------------------------------------------
 * Drop this into a Cloudflare Worker. It gives your theme section a public,
 * no-login lookup for:
 *   - normal Shopify orders (by order name / id / tracking number)
 *   - draft orders (by name / id)
 *   - live status from Shopify fulfillment events (in transit, out for
 *     delivery, delivered) - no paid tracking API required.
 *
 * ENV / SECRETS (Worker -> Settings -> Variables and Secrets)
 *   SHOPIFY_SHOP        = your-store.myshopify.com
 *   SHOPIFY_TOKEN       = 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 (custom app Admin API token, free)
 *   API_VERSION         = 2026-10  (optional)
 *   ALLOWED_ORIGINS     = https://pegasusprintsbharat.myshopify.com,https://pegasusprintsbharat.com
 *   TRACK_INDEX         = KV namespace binding (optional, speeds up AWB lookup)
 *   TRACK17_TOKEN       = 17TRACK API key (optional, only if you already have one)
 *
 * ENDPOINTS
 *   GET /track?q=1001            -> order / draft / tracking lookup
 *   GET /carrier?number=LP123... -> optional 17TRACK live status
 *   GET /health                  -> quick config check
 */

const API_VERSION = '2026-10';

const ORDER_FIELDS = `
fragment OrderFields on Order {
  id
  name
  createdAt
  displayFinancialStatus
  displayFulfillmentStatus
  tags
  totalPriceSet { shopMoney { amount currencyCode } }
  lineItems(first: 100) { nodes { quantity } }
  fulfillments(first: 10) {
    nodes {
      createdAt
      deliveredAt
      inTransitAt
      displayStatus
      trackingInfo(first: 5) { number company }
      events(first: 25, sortKey: HAPPENED_AT, reverse: true) {
        nodes { status happenedAt message city estimatedDeliveryAt }
      }
    }
  }
  metafield(namespace: "tracking", key: "status") { value }
}`;

const Q_ORDER = `${ORDER_FIELDS}
query LookupOrder($q: String!) {
  orders(first: 5, query: $q, sortKey: PROCESSED_AT, reverse: true) {
    nodes { ...OrderFields }
  }
}`;

const Q_ORDER_ID = `${ORDER_FIELDS}
query LookupOrderId($id: ID!) {
  order(id: $id) { ...OrderFields }
}`;

const Q_DRAFT = `query LookupDraft($q: String!) {
  draftOrders(first: 10, query: $q) {
    nodes {
      id
      name
      status
      createdAt
      completedAt
      tags
      totalPriceSet { shopMoney { amount currencyCode } }
      lineItems(first: 100) { nodes { quantity } }
      customAttributes { key value }
    }
  }
}`;

const Q_RECENT = `${ORDER_FIELDS}
query RecentOrders($after: String) {
  orders(first: 50, after: $after, sortKey: UPDATED_AT, reverse: true) {
    nodes { ...OrderFields }
    pageInfo { hasNextPage endCursor }
  }
}`;

const STEPS = [
  { key: 'confirmed', label: 'Order confirmed', detail: 'We have your order and are getting it ready.' },
  { key: 'fulfilled', label: 'Order fulfilled', detail: 'Your items are packed and the order is complete.' },
  { key: 'booked', label: 'Ready to dispatch', detail: 'Shipment is booked and the tracking ID is active.' },
  { key: 'dispatched', label: 'Dispatched', detail: 'Handed over to the carrier and on its way.' },
  { key: 'out_for_delivery', label: 'Out for delivery', detail: 'Your parcel is with the delivery partner today.' },
  { key: 'delivered', label: 'Delivered', detail: 'Delivered successfully. Enjoy your order!' }
];

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function fmt(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return String(iso);
  return String(d.getUTCDate()).padStart(2, '0') + ' ' + MONTHS[d.getUTCMonth()] + ' ' + d.getUTCFullYear();
}

function fmtMoney(money) {
  if (!money) return '';
  const n = Number(money.amount || 0);
  const pieces = n.toFixed(2).split('.');
  const grouped = pieces[0].replace(/\B(?=(\d{3})+(?!\d))/g, ',') + '.' + pieces[1];
  if (money.currencyCode === 'INR') return '₹' + grouped;
  return (money.currencyCode || '') + ' ' + grouped;
}

function flat(value) {
  return String(value == null ? '' : value).toLowerCase().replace(/[\s_\-]+/g, '');
}

function clean(raw) {
  return String(raw || '').trim().replace(/^#+/, '');
}

function idNumber(gid) {
  const parts = String(gid || '').split('/');
  return parts[parts.length - 1];
}

function statusFromText(text) {
  const s = flat(text);
  if (!s) return null;
  if (/unfulfilled|pending/.test(s)) return 0;
  if (/delivered|deliveredtoshipmentrecipient/.test(s)) return 5;
  if (/outfordelivery|outdelivery|atdestination|onvehicle/.test(s)) return 4;
  if (/intransit|shipped|dispatched|departure|pickedup|transit/.test(s)) return 3;
  if (/inforeceived|labelcreated|booked|ready/.test(s)) return 2;
  if (/fulfilled|packed|confirmed/.test(s)) return 1;
  return null;
}

function signalsFromTags(tags, attributes, metafield) {
  const parts = [];
  if (Array.isArray(tags)) parts.push(tags.join(' '));
  if (Array.isArray(attributes)) attributes.forEach(function (a) { parts.push(a.value || ''); });
  if (metafield && metafield.value) parts.push(metafield.value);
  return statusFromText(parts.join(' '));
}

function trackingNumbers(order) {
  const out = [];
  (order && order.fulfillments && order.fulfillments.nodes || []).forEach(function (f) {
    (f.trackingInfo && f.trackingInfo.nodes || []).forEach(function (t) {
      if (t.number) out.push(t.number);
    });
  });
  return out;
}

function timelineFor(step, times) {
  return STEPS.map(function (item, index) {
    let state = 'upcoming';
    if (index < step) state = 'done';
    if (index === step) state = 'current';
    return {
      key: item.key,
      label: item.label,
      detail: item.detail,
      state: state,
      time: (times && times[index]) || ''
    };
  });
}

function resolveOrder(order, extraText) {
  const times = {};
  let step = 0;
  let event = '';
  let eventTime = '';
  let carrier = '';
  let estimated = '';

  times[0] = fmt(order.createdAt);
  const tagStep = signalsFromTags(order.tags, null, order.metafield);
  if (tagStep !== null) step = Math.max(step, tagStep);

  const fulfillmentStatus = flat(order.displayFulfillmentStatus);
  if (fulfillmentStatus && fulfillmentStatus !== 'unfulfilled' && fulfillmentStatus !== 'pending') {
    step = Math.max(step, 1);
  }

  const fulfillments = (order.fulfillments && order.fulfillments.nodes) || [];
  const shipment = fulfillments.find(function (f) { return trackingNumbers({ fulfillments: { nodes: [f] } }).length; })
    || fulfillments[0];

  if (shipment) {
    step = Math.max(step, 2);
    times[2] = fmt(shipment.createdAt);
    const info = (shipment.trackingInfo && shipment.trackingInfo.nodes) || [];
    carrier = (info[0] && info[0].company) || '';
    if (shipment.inTransitAt) {
      step = Math.max(step, 3);
      times[3] = fmt(shipment.inTransitAt);
    }
    const events = (shipment.events && shipment.events.nodes) || [];
    events.forEach(function (e) {
      const s = flat(e.status);
      if (/shipped|intransit|departure|pickedup|dispatched/.test(s)) {
        step = Math.max(step, 3);
        if (!times[3]) times[3] = fmt(e.happenedAt);
      }
      if (/outfordelivery|outdelivery|atdestination/.test(s)) {
        step = Math.max(step, 4);
        times[4] = fmt(e.happenedAt);
        event = e.message || e.status;
        eventTime = fmt(e.happenedAt);
      }
      if (/delivered|deliveredtoshipmentrecipient/.test(s)) {
        step = Math.max(step, 5);
        times[5] = fmt(e.happenedAt);
        event = e.message || 'Delivered';
        eventTime = fmt(e.happenedAt);
      }
      if (!estimated && e.estimatedDeliveryAt) estimated = fmt(e.estimatedDeliveryAt);
    });
    if (shipment.deliveredAt) {
      step = 5;
      times[5] = fmt(shipment.deliveredAt);
      if (!eventTime) eventTime = fmt(shipment.deliveredAt);
      if (!event) event = 'Delivered';
    }
    if (flat(shipment.displayStatus) === 'delivered') step = 5;
  }

  if (extraText !== null && extraText !== undefined) {
    const override = statusFromText(extraText);
    if (override !== null) step = Math.max(step, override);
  }

  return {
    step: step,
    event: event,
    eventTime: eventTime,
    carrier: carrier,
    estimated: estimated,
    timeline: timelineFor(step, times)
  };
}

function normalizeOrder(order, source) {
  const info = resolveOrder(order, null);
  const items = ((order.lineItems && order.lineItems.nodes) || []).reduce(function (sum, line) {
    return sum + Number(line.quantity || 0);
  }, 0);
  return {
    source: source,
    name: order.name || '',
    displayName: order.name || '',
    id: idNumber(order.id),
    placed: fmt(order.createdAt),
    total: fmtMoney(order.totalPriceSet && order.totalPriceSet.shopMoney),
    items: items,
    financialStatus: order.displayFinancialStatus || '',
    fulfillmentStatus: order.displayFulfillmentStatus || '',
    tags: Array.isArray(order.tags) ? order.tags.join(' ') : '',
    trackingNumbers: trackingNumbers(order),
    fulfilledAt: info.timeline[2].time,
    carrier: info.carrier,
    currentStep: info.step,
    status: STEPS[info.step].label,
    event: info.event || STEPS[info.step].detail,
    eventTime: info.eventTime,
    estimatedDelivery: info.estimated,
    timeline: info.timeline
  };
}

function normalizeDraft(draft) {
  const step = signalsFromTags(draft.tags, draft.customAttributes, null);
  const finalStep = step === null ? (flat(draft.status) === 'completed' ? 2 : 0) : step;
  const items = ((draft.lineItems && draft.lineItems.nodes) || []).reduce(function (sum, line) {
    return sum + Number(line.quantity || 0);
  }, 0);
  return {
    source: 'draft',
    name: draft.name || '',
    displayName: draft.name || '',
    id: idNumber(draft.id),
    placed: fmt(draft.createdAt),
    total: fmtMoney(draft.totalPriceSet && draft.totalPriceSet.shopMoney),
    items: items,
    financialStatus: flat(draft.status),
    fulfillmentStatus: flat(draft.status),
    tags: Array.isArray(draft.tags) ? draft.tags.join(' ') : '',
    trackingNumbers: [],
    fulfilledAt: '',
    carrier: '',
    currentStep: finalStep,
    status: STEPS[finalStep].label,
    event: STEPS[finalStep].detail,
    eventTime: '',
    estimatedDelivery: '',
    timeline: timelineFor(finalStep, { 0: fmt(draft.createdAt) })
  };
}

async function gql(env, query, variables) {
  const shop = String(env.SHOPIFY_SHOP || '').trim().replace(/^https?:\/\//, '').replace(/\/$/, '');
  const response = await fetch('https://' + shop + '/admin/api/' + (env.API_VERSION || API_VERSION) + '/graphql.json', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Shopify-Access-Token': env.SHOPIFY_TOKEN || ''
    },
    body: JSON.stringify({ query: query, variables: variables || {} })
  });
  const json = await response.json().catch(function () { return {}; });
  if (json.errors && json.errors.length) throw new Error(json.errors[0].message || 'Shopify GraphQL error');
  return json.data || {};
}

async function findOrder(env, raw) {
  const value = clean(raw);
  if (/^\d+$/.test(value)) {
    try {
      const data = await gql(env, Q_ORDER_ID, { id: 'gid://shopify/Order/' + value });
      if (data.order) return data.order;
    } catch (error) { /* try name search next */ }
  }
  const data = await gql(env, Q_ORDER, { q: 'name:' + value.replace(/[#"]/g, '') });
  const nodes = (data.orders && data.orders.nodes) || [];
  if (nodes.length) return nodes[0];

  const general = await gql(env, Q_ORDER, { q: value.replace(/[#"]/g, '') });
  const generalNodes = (general.orders && general.orders.nodes) || [];
  return generalNodes.length ? generalNodes[0] : null;
}

async function findDraft(env, raw) {
  const value = clean(raw);
  const queries = [
    value.replace(/[#"]/g, ''),
    value,
    /^\d+$/.test(value) ? 'id:' + value : null
  ].filter(Boolean);

  for (const q of queries) {
    try {
      const data = await gql(env, Q_DRAFT, { q: q });
      const nodes = (data.draftOrders && data.draftOrders.nodes) || [];
      const hit = nodes.find(function (d) {
        return flat(d.name) === flat(value) || flat(idNumber(d.id)) === flat(value);
      });
      if (hit) return hit;
    } catch (error) { /* keep trying other query forms */ }
  }
  return null;
}

async function buildTrackingIndex(env) {
  let index = null;
  if (env.TRACK_INDEX) {
    try {
      const cached = await env.TRACK_INDEX.get('awb-index', 'json');
      if (cached && cached.at && Date.now() - cached.at < 6 * 3600 * 1000) index = cached.map;
    } catch (error) { /* ignore KV read errors */ }
  }
  if (index) return index;

  index = {};
  let after = null;
  const maxPages = env.TRACK_INDEX ? 6 : 2;
  for (let page = 0; page < maxPages; page++) {
    const data = await gql(env, Q_RECENT, { after: after });
    const connection = data.orders || {};
    ((connection.nodes) || []).forEach(function (order) {
      trackingNumbers(order).forEach(function (number) {
        index[flat(number)] = order.id;
      });
    });
    if (!connection.pageInfo || !connection.pageInfo.hasNextPage) break;
    after = connection.pageInfo.endCursor;
  }
  if (env.TRACK_INDEX) {
    try {
      await env.TRACK_INDEX.put('awb-index', JSON.stringify({ at: Date.now(), map: index }), { expirationTtl: 21600 });
    } catch (error) { /* ignore KV write errors */ }
  }
  return index;
}

async function findByTracking(env, raw) {
  const index = await buildTrackingIndex(env);
  const id = index[flat(clean(raw))];
  if (!id) return null;
  const data = await gql(env, Q_ORDER_ID, { id: id });
  return data.order || null;
}

async function getCarrier(env, number) {
  if (!env.TRACK17_TOKEN || !number) return { status: null };
  const response = await fetch('https://api.17track.net/track/v2.2/gettrackinfo', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', '17token': env.TRACK17_TOKEN },
    body: JSON.stringify([{ number: number }])
  });
  const json = await response.json().catch(function () { return {}; });
  const accepted = ((json.data && json.data.accepted) || [])[0];
  if (!accepted) return { status: null };
  const info = accepted.track_info || {};
  const latest = info.latest_status || {};
  const event = info.latest_event || {};
  return {
    status: latest.status || null,
    event: event.description || latest.sub_status_descr || '',
    eventTime: fmt(event.time_iso),
    carrier: ''
  };
}

function cors(request, env) {
  const origin = request.headers.get('Origin') || '';
  const allowed = String(env.ALLOWED_ORIGINS || '').split(',').map(function (s) { return s.trim(); }).filter(Boolean);
  let allow = '*';
  if (allowed.length) allow = allowed.indexOf(origin) !== -1 ? origin : allowed[0];
  return {
    'Access-Control-Allow-Origin': allow,
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Vary': 'Origin',
    'Cache-Control': 'no-store'
  };
}

function jsonResponse(body, status, headers) {
  return new Response(JSON.stringify(body), {
    status: status || 200,
    headers: Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, headers || {})
  });
}

export default {
  async fetch(request, env) {
    const headers = cors(request, env);
    const url = new URL(request.url);

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: headers });

    if (url.pathname === '/health') {
      return jsonResponse({
        ok: Boolean(env.SHOPIFY_SHOP && env.SHOPIFY_TOKEN),
        shop: env.SHOPIFY_SHOP || '',
        kv: Boolean(env.TRACK_INDEX),
        carrierApi: Boolean(env.TRACK17_TOKEN)
      }, 200, headers);
    }

    if (!env.SHOPIFY_SHOP || !env.SHOPIFY_TOKEN) {
      return jsonResponse({ error: 'Worker is not configured. Set SHOPIFY_SHOP and SHOPIFY_TOKEN.' }, 500, headers);
    }

    const q = String(url.searchParams.get('q') || '').trim();
    const number = String(url.searchParams.get('number') || '').trim();

    try {
      if (url.pathname === '/track') {
        if (!q || q.length > 60) return jsonResponse({ order: null, error: 'Invalid query.' }, 400, headers);

        const order = await findOrder(env, q);
        if (order) return jsonResponse({ found: true, order: normalizeOrder(order, 'order') }, 200, headers);

        const draft = await findDraft(env, q);
        if (draft) return jsonResponse({ found: true, order: normalizeDraft(draft) }, 200, headers);

        const tracked = await findByTracking(env, q);
        if (tracked) return jsonResponse({ found: true, order: normalizeOrder(tracked, 'tracking') }, 200, headers);

        return jsonResponse({ found: false, order: null }, 200, headers);
      }

      if (url.pathname === '/carrier') {
        if (!number || number.length > 60) return jsonResponse({ status: null }, 400, headers);
        const carrier = await getCarrier(env, number);
        return jsonResponse(carrier, 200, headers);
      }

      return jsonResponse({ error: 'Not found. Use /track?q= or /carrier?number=' }, 404, headers);
    } catch (error) {
      return jsonResponse({ error: error && error.message ? error.message : 'Lookup failed.' }, 502, headers);
    }
  }
};
