const {onCall, HttpsError} = require('firebase-functions/v2/https');
const {onSchedule} = require('firebase-functions/v2/scheduler');
const {onDocumentCreated} = require('firebase-functions/v2/firestore');
const {defineSecret} = require('firebase-functions/params');
const admin = require('firebase-admin');
const cheerio = require('cheerio');
const {PDFParse} = require('pdf-parse');
const ical = require('node-ical');
const dns = require('dns').promises;
const net = require('net');
const vehicleMaintenance = require('./vehicle-maintenance');
const chatContext = require('./chat-context');
const lunchMenuParser = require('./lunch-menu');
const vehicleTasks = require('./vehicle-tasks');
const {composeSharedItemAlert} = require('./shared-item-alert');

admin.initializeApp();

const claudeApiKey = defineSecret('CLAUDE_API_KEY');
const openWeatherApiKey = defineSecret('OPEN_WEATHER_API_KEY');

/**
 * Pick the cheapest available Claude model (haiku preferred) and call it with a prompt.
 * Shared by the aiProxy callable and the daily briefing generator so both stay in sync.
 */
async function callClaude(token, prompt, maxTokens = 1024, history = [], options = {}) {
  const modelsResponse = await fetch('https://api.anthropic.com/v1/models', {
    headers: { 'x-api-key': token, 'anthropic-version': '2023-06-01' }
  });
  let model = 'claude-3-5-haiku-20241022';
  if (modelsResponse.ok) {
    const modelsData = await modelsResponse.json();
    const models = modelsData.data || [];
    const haiku = models.find(m => m.id.includes('haiku'));
    const sonnet = models.find(m => m.id.includes('sonnet'));
    model = (haiku || sonnet || models[0])?.id || model;
  }

  const response = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': token,
      'anthropic-version': '2023-06-01'
    },
    body: JSON.stringify({
      model,
      max_tokens: maxTokens,
      messages: [...history, { role: 'user', content: prompt }],
      // Haiku 5.x thinks by default, and thinking tokens count against max_tokens: a call can spend its
      // whole budget thinking and return no text. These calls are short, structured or conversational
      // answers that don't need it, so it's off for every Haiku. Other models reject or constrain
      // {type: 'disabled'}, so they are left alone.
      ...(/haiku/.test(model) && options.thinking !== 'on' ? { thinking: { type: 'disabled' } } : {})
    })
  });

  if (!response.ok) {
    const errorData = await response.json().catch(() => ({}));
    console.error('Claude API error response:', JSON.stringify(errorData));
    throw new Error(errorData.error?.message || `API request failed: ${response.status}`);
  }

  const result = await response.json();
  // Join every text block — the reply may lead with a non-text block, so content[0] isn't always text.
  const text = (Array.isArray(result.content) ? result.content : [])
    .filter(block => block?.type === 'text' && block.text)
    .map(block => block.text)
    .join('')
    .trim();
  if (!text) {
    console.error('Claude returned no text:', JSON.stringify({
      model,
      stop_reason: result.stop_reason,
      content: result.content
    }));
    throw new Error(`Invalid response format from Claude API (stop_reason: ${result.stop_reason || 'unknown'})`);
  }
  return text;
}

/**
 * Validates and trims a client-supplied prior-turns array before it's forwarded to Claude,
 * so a reply like "Yes" to the assistant's own previous question can be resolved — untrusted
 * client input, so shape/role/length are all checked rather than passed through as-is.
 */
function sanitizeConversationHistory(history) {
  if (!Array.isArray(history)) return [];
  return history
    .filter(m => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim())
    .slice(-10)
    .map(m => ({ role: m.role, content: m.content.slice(0, 2000) }));
}

exports.aiProxy = onCall({ secrets: ['CLAUDE_API_KEY'] }, async (request) => {
  if (!request.auth) {
    throw new HttpsError('unauthenticated', 'Sign-in required');
  }

  const token = claudeApiKey.value();

  if (!token) {
    throw new HttpsError('internal', 'Claude API key not configured');
  }

  const { prompt } = request.data;

  if (!prompt || typeof prompt !== 'string') {
    throw new HttpsError('invalid-argument', 'Prompt is required and must be a string');
  }

  try {
    const text = await callClaude(token, prompt);
    return { success: true, text };
  } catch (error) {
    console.error('Claude API error:', error);
    throw new HttpsError('internal', error.message || 'Unknown error occurred');
  }
});

// ---------------------------------------------------------------------------
// AI orchestrator — shared entry point for client-triggered AI features.
// Unlike aiProxy (which just relays a client-built prompt), each featureType here owns
// its own prompt template server-side, so the client sends a small structured payload
// instead of prose it assembled itself. New features should be added here rather than
// building another prompt client-side and hitting aiProxy directly.
// ---------------------------------------------------------------------------

const GROCERY_STORE_SECTIONS = [
  'Produce', 'Bakery', 'Deli/Meat', 'Dairy', 'Frozen', 'Canned Goods',
  'Dry Goods', 'Condiments', 'Snacks', 'Beverages', 'Health/Beauty', 'Household', 'Other'
];

// The family notebook's kinds and the detail fields each one carries (mirrors src/app/services/note-kinds.ts).
const NOTEBOOK_KINDS = {
  provider: { about: 'a service professional or business to call again (plumber, dentist, mechanic, vet)', fields: ['business', 'phone', 'email', 'address', 'website', 'status (used | recommended | avoid)', 'recommendedBy', 'lastUsed (YYYY-MM-DD)'] },
  place: { about: 'a place worth remembering (restaurant, park, trip spot)', fields: ['address', 'phone', 'website', 'hours'] },
  warranty: { about: 'a warranty or purchase record for an item', fields: ['purchasedOn (YYYY-MM-DD)', 'expiresOn (YYYY-MM-DD)', 'vendor', 'serialNumber', 'claimInfo'] },
  service: { about: 'a job a provider completed (sewer line cleared, furnace tuned, oil change): what was done and how it went in "body", the provider\'s name in "provider"', fields: ['provider', 'doneOn (YYYY-MM-DD, resolved from today\'s date)', 'cost (as said, e.g. $285)', 'coveredUntil (YYYY-MM-DD, only if a guarantee was mentioned)', 'nextDue (YYYY-MM-DD, only if a follow-up or repeat was recommended)'] },
  howto: { about: 'how to do something around the house, car or tech', fields: [] },
  note: { about: 'any other free-form note', fields: [] }
};
const NOTEBOOK_KINDS_BLOCK = Object.entries(NOTEBOOK_KINDS).map(([kind, def]) =>
  `  - "${kind}": ${def.about}` + (def.fields.length ? `. data keys: ${def.fields.join(', ')}` : '')
).join('\n');

// Shared item shape/instructions for anything that asks the model to turn free text into
// structured event/reminder/todo/shopping_item/fact/note records — used by 'family-chat' so a
// chat message can both get a reply and (optionally) propose data to create.
const ITEM_SCHEMA_BLOCK = (
  `Classify each item as exactly one of these types:\n` +
  `- "event": has a specific date/time and describes something happening (e.g. "soccer practice Tuesday at 4")\n` +
  `- "reminder": a task tied to a specific date/time, phrased as a reminder (e.g. "remind me to bring snacks tomorrow")\n` +
  `- "todo": a task. With a "date" it goes on the calendar as a task; with no date it goes to the undated backlog\n` +
  `- "shopping_item": something to buy or add to the shopping list (e.g. "we need milk", "add paper towels to the list")\n` +
  `- "fact": a persistent statement about a person or household rule, not a scheduled item (e.g. ` +
  `"Remi is allergic to shellfish", "oil change every 5000 miles"). Facts are short and are shown to you in every ` +
  `future conversation, so use "note" instead for anything longer or only occasionally useful\n` +
  `- "note": something to keep in the family notebook for later lookup. Set "noteKind" to one of:\n` +
  `${NOTEBOOK_KINDS_BLOCK}\n` +
  `  When unsure which kind fits, use noteKind "note" — never drop information because it doesn't fit a kind. ` +
  `Put details a kind has a field for in "data", and everything else in "body".\n\n` +
  `Each item has this shape (omit fields that don't apply to its type):\n` +
  `{\n` +
  `  "type": "event" | "reminder" | "todo" | "shopping_item" | "fact" | "note",\n` +
  `  "title": "short title (for event/reminder/todo/shopping_item/note; for a provider, their name)",\n` +
  `  "noteKind": "provider" | "place" | "warranty" | "service" | "howto" | "note" (for note only),\n` +
  `  "body": "free-text details not covered by a field (for note only)",\n` +
  `  "tags": ["short lowercase keywords like plumbing, emergency, dentist"] (for note only),\n` +
  `  "data": { "fieldKey": "value" } (for note only; only the field keys listed for its kind, omit what wasn't said),\n` +
  `  "factText": "the fact, verbatim or lightly cleaned up (for fact only)",\n` +
  `  "category": "for a fact: dietary | preference | maintenance | medical | schedule | other. For a note: a short lowercase area such as house, vehicle, medical, dental, pet, school, legal, financial, other",\n` +
  `  "date": "YYYY-MM-DD (for event/reminder/todo, resolved from today's date above)",\n` +
  `  "time": "HH:mm 24-hour, or null if no time was given (for event/reminder)",\n` +
  `  "person": "a name from the known list above, or the mentioned name/pronoun as written, or null",\n` +
  `  "confidence": { "date": "high"|"low", "time": "high"|"low", "person": "high"|"low" },\n` +
  `  "inferredNote": "a short note explaining any default you applied (e.g. 'No time given — defaulted ` +
  `to 9:00 AM'), or null if nothing was inferred"\n` +
  `}\n\n` +
  `Only mark a field "high" confidence if the statement stated it explicitly or it follows unambiguously ` +
  `(e.g. "tomorrow" resolved from today's date is high confidence). Never silently guess a "high" ` +
  `confidence — when you apply a default, mark that field "low" and explain it in inferredNote.`
);

const ORCHESTRATOR_TEMPLATES = {
  'day-profile-classify': {
    // Reads calendar events for what they change about a child's school day. Not logged: the client
    // keeps its own per-event record of what it applied, and an aiSuggestions row per event would be noise.
    usesMemory: true,
    logSuggestion: false,
    maxTokens: 3000,
    buildPrompt: (payload, context) => {
      const children = (payload.children || []).map(c => `- ${c.name} (id "${c.id}")`).join('\n');
      const events = (payload.events || []).map(e => (
        `- id "${e.id}": "${e.summary}" on ${e.date}` +
        (e.allDay ? ' (all day)' : ` from ${e.startTime} to ${e.endTime}`) +
        (e.location ? `, at ${e.location}` : '') +
        (e.description ? `, notes: ${String(e.description).slice(0, 300)}` : '')
      )).join('\n');
      const factsClause = context.facts.length
        ? `\nHousehold facts that may help: ${context.facts.join('; ')}.\n`
        : '';
      return (
        `You read calendar events and decide which ones change a child's school day. Children:\n${children}\n` +
        factsClause + `\nEvents:\n${events}\n\n` +
        `For each event that affects a child's school day, or that carries a special instruction for it, give one ` +
        `entry (an event can have one schedule entry and one "fact" entry). Skip events that are neither. Each entry:\n` +
        `{"eventId": "...", "memberId": "<child id, or null if you can't tell which child>", ` +
        `"kind": "dropoff" | "pickup" | "noSchool" | "fact", "time": "HH:mm" (24-hour) or null, ` +
        `"text": "the note, only for kind fact", "confidence": 0 to 1}\n\n` +
        `Meanings:\n` +
        `- "dropoff": the child must be dropped off at this time, which replaces the regular school start ` +
        `(an early drop-off for a class or program; a late start).\n` +
        `- "pickup": the child must be picked up at this time, which replaces the regular dismissal ` +
        `(an early release, or an event that says someone is picking the child up).\n` +
        `- "noSchool": no school that day (holiday, teacher work day, conference day, snow day). time is null.\n` +
        `- "fact": something the family must know or do for the child that day: what to wear or bring (spirit ` +
        `day, color day, pajama day, picture day, field trip, show and tell), a permission slip or item due. ` +
        `time is null. "text" is one short imperative line that includes the detail and the occasion, e.g. ` +
        `"Wear orange for Unity Day" or "Bring a sack lunch for the field trip". Ordinary classes and ` +
        `appointments are not facts, and a fact must be stated or clearly implied by the event, never invented. ` +
        `An event that is itself the parent's own commitment (volunteering, helping at, attending or chaperoning ` +
        `a class party or school event, e.g. "Do Fall Bingo at Remi's class party!") is a calendar entry for the ` +
        `parent, not an instruction for the child: do not turn it into a fact, and never invent something to bring ` +
        `or do from it. Only make a fact when the event text itself names what the child or family must wear, bring ` +
        `or hand in.\n` +
        `Rules:\n` +
        `- Use the time the event says the drop-off or pick-up happens, not necessarily its start time or end time.\n` +
        `- Never guess a time. If it isn't stated or clearly implied, use null for time and a low confidence.\n` +
        `- Appointments, birthday parties, practices and other things that don't replace the regular school ` +
        `drop-off, pick-up or school day are not entries.\n` +
        `- confidence is how sure you are the event means what the entry says AND that it is about that child.\n\n` +
        `Respond with ONLY a JSON object {"items": [...]} — no other text. Use {"items": []} if none apply.`
      );
    },
    parseResponse: extractJson
  },
  'grocery-aisle-hint': {
    // Fired once per grocery item on every list load — no accept/reject action exists for
    // it, so it's excluded from the aiSuggestions log to avoid flooding it with permanently-
    // "pending" noise, and it skips the memory lookup since a fact/recent-context lookup has
    // nothing to add to "which aisle is milk in".
    usesMemory: false,
    logSuggestion: false,
    maxTokens: 100,
    buildPrompt: (payload) => (
      `In which aisle or section of a grocery store would I typically find "${payload.itemName}"? ` +
      `Respond with ONLY a JSON object of the exact shape {"location": "..."} — no other text. The ` +
      `"location" value should be a brief, specific answer, e.g. "Produce section" or "Dairy aisle, near ` +
      `the milk" or "Baking aisle, with flour and sugar". Commit to the single most likely place — never ` +
      `list alternatives or use "or" to offer a second aisle, even if the item is sometimes stocked elsewhere.`
    ),
    parseResponse: extractJson
  },
  'grocery-categorize': {
    usesMemory: false,
    logSuggestion: false,
    maxTokens: 500,
    buildPrompt: (payload) => (
      `Categorize these grocery items into store sections. For each item, choose ONE category from this ` +
      `list: ${GROCERY_STORE_SECTIONS.join(', ')}.\n\nItems: ${(payload.itemNames || []).join(', ')}\n\n` +
      `Respond with ONLY a JSON object mapping each item name to its category — no other text. Example ` +
      `format:\n{"milk": "Dairy", "apples": "Produce", "bread": "Bakery"}`
    ),
    parseResponse: extractJson
  },
  'recipe-suggestions': {
    // Recipes are a rare, deliberate ask (unlike the per-item grocery calls above), and
    // dietary facts genuinely change what a "good" suggestion looks like, so this one uses
    // memory and logs to aiSuggestions.
    usesMemory: true,
    logSuggestion: true,
    maxTokens: 2048,
    buildPrompt: (payload, context) => {
      const factsClause = context.facts.length
        ? ` Keep in mind these household facts: ${context.facts.join('; ')}.`
        : '';
      return (
        `You are a helpful cooking assistant for a family. Provide practical, family-friendly recipes.` +
        `${factsClause}\n\nGenerate 3 recipe suggestions based on: ${payload.prompt}\n\n` +
        `Respond with ONLY a JSON array of recipes, no other text, in this exact format:\n` +
        `[\n  {\n    "name": "Recipe Name",\n    "description": "Brief description",\n` +
        `    "prepTime": 15,\n    "cookTime": 30,\n    "servings": 4,\n` +
        `    "ingredients": ["ingredient 1", "ingredient 2"],\n` +
        `    "instructions": ["step 1", "step 2"],\n    "tags": ["tag1", "tag2"]\n  }\n]`
      );
    },
    parseResponse: extractJsonArray
  },
  'remi-quiz-question': {
    usesMemory: false,
    logSuggestion: false,
    maxTokens: 300,
    buildPrompt: (payload) => {
      switch (payload.category) {
        case 'spelling':
          return (
            `Generate 1 unique and creative spelling question for a 5-6 year old child. Use variety in ` +
            `word selection across these categories:\n\n` +
            `EASY WORDS (3-4 letters): cat, dog, sun, run, hat, mat, box, fox, bat, rat, bug, hug, jet, net, pen, hen, top, mop, car, jar\n` +
            `MEDIUM WORDS (4-6 letters): happy, silly, funny, apple, pizza, tiger, ninja, magic, dragon, robot, wizard, castle, banana, cookie, rocket, turtle, monkey, pencil\n` +
            `MINECRAFT THEMED: mine, cave, dirt, wood, tree, gold, iron, crop, farm, food, chest, sword, block, stone, craft\n` +
            `NATURE WORDS: bird, fish, frog, leaf, seed, moon, star, rain, snow, wind\n` +
            `ACTION WORDS: swim, jump, run, hop, skip, play, read, sing, dance, climb\n\n` +
            `Pick ONE word randomly from ANY category above (mix it up!). Create an engaging sentence ` +
            `that relates to Minecraft, nature, or something fun. Respond with ONLY a JSON object, no ` +
            `other text, in this format:\n` +
            `{"word": "dragon", "sentence": "Can you spell DRAGON? In Minecraft, the ender dragon flies ` +
            `in the sky!", "hint": "A big flying creature that breathes fire"}`
          );
        case 'math':
          return (
            `Generate 1 simple math question for a 5-6 year old child. Use addition or subtraction with ` +
            `numbers 1-10 only. Make it fun and engaging. Respond with ONLY a JSON object, no other text, ` +
            `in this format:\n` +
            `{"question": "If you have 3 blocks and get 2 more, how many blocks do you have?", "answer": "5"}`
          );
        case 'fun-facts':
          return (
            `Generate 1 fun multiple choice question for a 5-6 year old child about Minecraft or animals ` +
            `or nature. Make it fun and educational. Respond with ONLY a JSON object, no other text, in ` +
            `this format:\n` +
            `{"question": "What do creepers in Minecraft do?", "correctAnswer": "Explode", ` +
            `"options": ["Explode", "Fly", "Swim", "Sleep"]}`
          );
        default:
          throw new Error(`Unknown quiz category: ${payload.category}`);
      }
    },
    parseResponse: extractJson
  },
  'dashboard-welcome-message': {
    usesMemory: false,
    logSuggestion: false,
    maxTokens: 60,
    buildPrompt: () => (
      `Write a very brief, friendly, and colloquial welcome message (maximum 15 words) for a family ` +
      `command center app that helps families manage their schedules, grocery lists, and daily activities. ` +
      `Make it warm and encouraging. Respond with ONLY a JSON object of the exact shape {"text": "..."} — ` +
      `no other text.`
    ),
    parseResponse: extractJson
  },
  'dashboard-clothing-recommendation': {
    usesMemory: false,
    logSuggestion: false,
    maxTokens: 100,
    buildPrompt: (payload) => (
      `Based on this weather: ${payload.temperature}°F, ${payload.description}, humidity ` +
      `${payload.humidity}%, wind ${payload.windSpeed} mph - write ONE short, friendly sentence (max 15 ` +
      `words) suggesting what to wear including both clothing AND footwear. Be conversational and helpful. ` +
      `Respond with ONLY a JSON object of the exact shape {"text": "..."} — no other text.`
    ),
    parseResponse: extractJson
  },
  'memory-correction': {
    // Turns the user's free-text correction of an assistant reply into one durable, standalone
    // household fact (and, when it contradicts a saved fact, which fact it replaces). The
    // client shows the result as a fact card the user confirms, like any other chat item.
    usesMemory: false,
    logSuggestion: false,
    maxTokens: 400,
    buildContext: async (db) => {
      const snap = await db.collection('notes').where('kind', '==', 'fact').get();
      return { savedFacts: snap.docs.map(d => ({ id: d.id, text: d.data().body || d.data().title })) };
    },
    buildPrompt: (payload, context) => {
      const clip = (text, max) => String(text || '').slice(0, max);
      const factsList = context.savedFacts.length
        ? context.savedFacts.map(f => `- [${f.id}] ${f.text}`).join('\n')
        : '(none saved yet)';
      return (
        `A family's assistant gave a reply the user says is wrong. Turn the user's correction into ONE ` +
        `durable household fact that will be shown to the assistant in every future conversation.\n\n` +
        `User's question: ${clip(payload.question, 1000) || '(not available)'}\n` +
        `Assistant's reply: ${clip(payload.reply, 2000)}\n` +
        `User's correction: ${clip(payload.correction, 1000)}\n\n` +
        `Already-saved household facts (id in brackets):\n${factsList}\n\n` +
        `Write factText as a short, self-contained statement that makes sense with no conversation ` +
        `around it. State the correct information plainly, and include the distinction that was ` +
        `confused when that helps prevent the same mistake. Do not mention "the assistant" or "the reply". ` +
        `If the correction contradicts or refines a saved fact, set replacesFactId to that fact's id, and ` +
        `make factText the complete updated statement; otherwise set it to null. category must be one of: ` +
        `dietary, preference, maintenance, medical, schedule, other.\n\n` +
        `Respond with ONLY a JSON object of this exact shape, no other text:\n` +
        `{"factText": "...", "category": "schedule", "replacesFactId": null}`
      );
    },
    parseResponse: (raw) => {
      const parsed = extractJson(raw);
      return {
        factText: String(parsed.factText || '').trim(),
        category: parsed.category || 'other',
        replacesFactId: parsed.replacesFactId || null
      };
    }
  },
  'family-chat': {
    // Hybrid template: replies conversationally AND decides whether the message asks to
    // create/save something (event, reminder, todo, shopping item, or fact). Structured
    // items are logged per-item to aiSuggestions (logSuggestion: 'items-field') so each can
    // be independently accepted/edited/rejected from its own inline chat card — this is the
    // single entry point for what used to be the separate 'quick-add-parse' template behind
    // its own FAB; the chat is now the only place free-text data creation happens.
    usesMemory: true,
    logSuggestion: 'items-field',
    maxTokens: 1500,
    buildContext: buildFamilyChatContext,
    buildPrompt: (payload, context) => {
      const factsClause = context.facts.length
        ? ` Household facts to keep in mind: ${context.facts.join('; ')}. These facts come from the family ` +
          `themselves, so if one conflicts with a reference document or your own assumption, trust the fact.`
        : '';
      const recentClause = context.recentContext.length
        ? ` Recent household context: ${context.recentContext.join('; ')}.`
        : '';
      const scheduleClause = context.scheduleSummary
        ? `\nToday's schedule: ${context.scheduleSummary}.`
        : '';
      const weatherClause = context.weatherSummary
        ? `\nCurrent weather: ${context.weatherSummary}.`
        : '';
      const lunchMenuClause = `\nSchool lunch menu entered for the next two weeks: ` +
        `${(context.lunchMenu || []).length ? context.lunchMenu.join('; ') : 'nothing entered'}. ` +
        `For a school lunch question about a day, answer from this list; a day not listed has no menu entered yet.`;
      const calendarClause = context.calendarEvents.length
        ? `\nUpcoming calendar events (already-finished ones are removed; the soonest come first): ${context.calendarEvents.join('; ')}.` +
          `\nAn event applies only on the exact date listed. Many repeat on certain weekdays only (a Monday/Wednesday program), so never move one to another day, and never say a day has an early drop-off, pick-up or other change unless an event or note is listed for that very date.` +
          `\nAn entry titled "Busy (details hidden)" is only a time block from a work calendar: it has no details and no known owner. ` +
          `Mention it only when asked about availability or free time. Never call it an activity or assign it to a person, especially a child.`
        : '';
      const peopleNowClause = (context.peopleNextUp || []).length
        ? `\nWhere each person is in their regular day right now: ${context.peopleNextUp.join('; ')}.` +
          `\nTimes marked "usually" are only the regular routine. If a calendar event or note for that day gives a ` +
          `different drop-off or start (an early drop-off, a late start), that replaces the usual time: give only the ` +
          `one that applies, never both.`
        : '';
      const specialFactsClause = (context.specialFacts || []).length
        ? `\nSpecial things to remember today (mention these when they're relevant, e.g. what to wear or bring): ${context.specialFacts.join('; ')}.`
        : '';
      const hardDeadlinesClause = (context.hardDeadlines || []).length
        ? `\nTasks with a HARD DEADLINE (it is crucial they are finished by then; not done yet): ${context.hardDeadlines.join('; ')}.` +
          `\nCall these out when they are due today, tomorrow or overdue, and weigh them when suggesting what to do or fit in.`
        : '';
      const todosClause = context.todos.length
        ? `\nBacklog tasks (no day set): ${context.todos.join('; ')}.`
        : '';
      const groceryClause = (context.pantryItems || []).length || context.groceryItems.length
        ? `\nFood on hand: ` +
          `${(context.pantryItems || []).length ? `${context.pantryItems.join(', ')}` : 'nothing recently bought is recorded'}.` +
          `\nStill on the shopping list (not bought yet, so NOT in the house): ` +
          `${context.groceryItems.length ? context.groceryItems.join(', ') : 'nothing'}.` +
          `\nWhen suggesting meals, treat "on hand" items as available now and keep the two groups clearly ` +
          `apart: say what can be made right now from what's on hand (plus basic staples like salt, pepper, ` +
          `oil, and water), and separately what could be made if the outstanding ` +
          `shopping-list items get bought, naming the items that would be missing. Never present a ` +
          `shopping-list item as something already available. An ingredient that appears in neither list ` +
          `might still be in the pantry from earlier — if a meal needs one, flag it as "if you already have ` +
          `it" rather than counting it as available or missing.`
        : '';
      const alertsClause = context.alerts.length
        ? `\nActive alerts: ${context.alerts.join('; ')}.`
        : '';
      const vehiclesClause = (context.vehicles || []).length
        ? `\nVehicles (odometers marked "about" are estimated from past usage, not read off the car): ` +
          `${context.vehicles.join(' | ')}.`
        : '';
      const notebookClause = (context.notebook || []).length
        ? `\nThe family notebook (service providers, places, warranties, how-tos and notes they saved). When asked ` +
          `who to call, where something is, how to do something or similar, answer from it and give the saved details ` +
          `(phone, address) in full. If nothing in it matches, say it isn't saved rather than guessing, and offer to ` +
          `save it once they have the details. Entries:\n- ${context.notebook.join('\n- ')}`
        : '';
      const restaurantsClause = (context.restaurants || []).length
        ? `\nRestaurants the family saved on the Food page. When asked where to eat, what to order in, or for a ` +
          `dinner out, suggest from this list (and only this list): match the way of eating they ask for ` +
          `(dine in, delivery or takeout), and when you suggest delivery or takeout name the best way to order and ` +
          `why. Weigh the weather, the time, who's free on the calendar and any notes saved for the restaurant ` +
          `(allergies, favorite dishes). Offer one to three picks with a short reason each, not the whole list. A ` +
          `food or cuisine they name (sushi, pizza, tacos, salad) is a strict filter: judge each restaurant by its ` +
          `cuisine and notes, suggest only those that serve it, and don't mention the others at all, not even to ` +
          `rule them out or as "other saved options". If only one fits, suggest only that one. If ` +
          `nothing saved fits, say so rather than inventing a restaurant, and offer to save one. A restaurant that ` +
          `can be ordered from starts with a marker like [Order 3]. Whenever you suggest one of those for ` +
          `delivery or takeout, end its line with that exact marker so the person gets a one-tap order button ` +
          `(never write a link or app name for it yourself, and never write a marker for anything else). ` +
          `Restaurants:\n- ` +
          `${context.restaurants.join('\n- ')}`
        : '';
      const referenceClause = (context.referenceDocs || []).length
        ? `\n\nReference documents the family saved (flyers, guides, notes). For questions they cover, answer ` +
          `from them and don't invent details they don't contain. Right after a fact taken from a document, cite ` +
          `it with that document's marker exactly as numbered below, like [Doc 2] (never write the marker for ` +
          `anything else, and don't describe the marker). Each document ` +
          `applies only to the situation its title describes: rules for a non-school-day program (what to send, when ` +
          `to arrive, field trips) don't apply on a regular school day, so never carry them over to one:\n` +
          context.referenceDocs.map((d, i) => `### [Doc ${i + 1}] ${d.title}\n${d.text}`).join('\n\n')
        : '';
      const peopleClause = (payload.knownPeople || []).length
        ? ` Known family member names: ${payload.knownPeople.join(', ')}. If a mentioned person matches ` +
          `one of these, use that exact name.`
        : '';
      return (
        `You are a helpful family assistant for a family command center app. Today is ` +
        `${context.todayWeekday}, ${context.today} — use this as the reference date for "today", ` +
        `"tomorrow", and any other relative dates. The next two weeks, for resolving "this Friday", "next Monday" ` +
        `and similar: ${context.upcomingDatesLine}. "This <weekday>" is the first such day listed, counting today; ` +
        `"next <weekday>" is the one after. Right now it is ${context.nowLabel}. Always look ahead from ` +
        `this moment: never mention anything that has already finished today, and don't summarize the whole day. ` +
        `Something dated today with no time (a field trip, a class day) is over once it's evening, so don't bring it up. ` +
        `For "what's happening", "what's next" or similar, give each person only what comes next for them: their ` +
        `next event or commitment, and when relevant the start of their next school or work day if nothing else is ` +
        `coming up before it (late in the evening that usually means tomorrow morning). Skip people with nothing ` +
        `upcoming rather than listing empty days. Be friendly and helpful. Keep replies short: lead with ` +
        `the answer in one or two sentences, add detail only when it's needed, and never restate the question or ` +
        `add a closing offer to help. When there are several things to list (events, tasks, times, options), use ` +
        `a short markdown bullet list with the time or name in bold first, one line per item, instead of a ` +
        `paragraph. Use a short bold label rather than a heading to separate parts. Use the household information below when it's relevant to the question — don't recite ` +
        `all of it unless asked.${factsClause}${recentClause}${scheduleClause}${lunchMenuClause}${peopleNowClause}${specialFactsClause}${weatherClause}${calendarClause}` +
        `${todosClause}${hardDeadlinesClause}${groceryClause}${alertsClause}${vehiclesClause}${notebookClause}${restaurantsClause}${peopleClause}${referenceClause}\n\nThe user said: ${payload.message}\n\n` +
        `In addition to replying, decide whether the user is asking you to create or save something. Most ` +
        `messages are just questions or conversation and should yield no items — only propose items when ` +
        `the user is clearly asking you to add/save/remember/schedule something (e.g. "remind me to...", ` +
        `"add ... to the list", "we have soccer practice Tuesday", "remember that..."). A single message can ` +
        `yield multiple items — split them.\n\n${ITEM_SCHEMA_BLOCK}\n\n` +
        `Respond with ONLY a JSON object of this exact shape, no other text:\n` +
        `{\n` +
        `  "reply": "your conversational response to the user's message, as you'd normally answer",\n` +
        `  "items": [ ] // zero or more items in the shape above, or an empty array if nothing should be created\n` +
        `}`
      );
    },
    parseResponse: (raw) => {
      const parsed = extractJson(raw);
      return { text: (parsed.reply || '').trim(), items: Array.isArray(parsed.items) ? parsed.items : [] };
    }
  }
};

/** How long a checked-off shopping-list item counts as "still in the house". */
const PANTRY_WINDOW_DAYS = 14;

/** The orchestrator context minus the bulky reference-doc text — the log only needs to know which docs were used. */
function loggableContext(context) {
  if (!context.referenceDocs) return context;
  return { ...context, referenceDocs: context.referenceDocs.map(d => d.title) };
}

/** Facts and still-relevant recent-context entries for a member (or the whole household). */
async function buildOrchestratorMemoryContext(db, memberId) {
  const now = new Date();
  const [factsSnap, contextSnap] = await Promise.all([
    db.collection('notes').where('kind', '==', 'fact').get(),
    db.collection('recentContext').get()
  ]);

  const facts = factsSnap.docs
    .map(d => d.data())
    .filter(f => !f.memberId || f.memberId === memberId)
    .map(f => f.body || f.title);

  const recentContext = contextSnap.docs
    .map(d => d.data())
    .filter(c => !c.archivedAt && (!c.relevantDateEnd || new Date(c.relevantDateEnd) >= now))
    .map(c => c.description);

  return { facts, recentContext };
}

/** Minutes since midnight for a moment, read in the family's time zone. */
function nowMinutesInTz(date) {
  const label = date.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', hourCycle: 'h23', timeZone: TIME_ZONE });
  const [hour, minute] = label.split(':').map(Number);
  return hour * 60 + minute;
}

/** Parses a stored "HH:mm" 24-hour schedule time (e.g. school startTime) into minutes since midnight. */
function parseHHmmToMinutes(hhmm) {
  if (!hhmm) return null;
  const [hour, minute] = hhmm.split(':').map(Number);
  return hour * 60 + minute;
}

/** Parses a displayed "H:MM AM/PM" activity time (as produced by fetchActivitiesForDate) into minutes since midnight. */
function parseClockLabelToMinutes(label) {
  const match = /^(\d{1,2}):(\d{2})\s*(AM|PM)$/i.exec((label || '').trim());
  if (!match) return null;
  let hour = Number(match[1]) % 12;
  if (match[3].toUpperCase() === 'PM') hour += 12;
  return hour * 60 + Number(match[2]);
}

/**
 * Gathers a snapshot of household data for family-chat: the client's last-synced
 * Google Calendar events (googleCalendarCache/{uid}, the asker's own, written by GoogleCalendarService
 * on every load), Remi's schedule for today (from the cached daily briefing, or
 * computed live if no briefing exists yet), open to-dos, the shopping list, and any
 * pending smart alerts. Anything tied to a specific time of day — calendar events,
 * today's activities, meal plans — is dropped once that time has passed, even
 * earlier the same day, since it's no longer actionable for the person asking.
 */
async function buildFamilyChatContext(db, payload, caller = {}) {
  const now = new Date();
  const today = toDateStr(now);
  const horizon = new Date(now.getTime() + 14 * 24 * 60 * 60 * 1000);

  const [calendarCacheDoc, briefingDoc, todosSnap, grocerySnap, alertsSnap, householdDoc, appEventsSnap, vehiclesSnap, vehicleRecordsSnap, odometerSnap, notesSnap, restaurantsSnap] = await Promise.all([
    // Only the asker's own Google events: the cache is per account, so private calendars never reach someone else's chat.
    caller.uid ? db.collection('googleCalendarCache').doc(caller.uid).get() : Promise.resolve(null),
    db.collection('remi-daily-briefing').doc(today).get(),
    db.collection('backlog').where('completed', '==', false).get(),
    db.collection('groceryItems').get(),
    db.collection('smartAlerts').where('status', '==', 'pending').get(),
    db.collection('household').doc('main').get(),
    db.collection('calendarEvents').get(),
    db.collection('vehicles').get(),
    db.collection('maintenanceRecords').get(),
    db.collection('odometerReadings').get(),
    db.collection('notes').get(),
    db.collection('restaurants').get()
  ]);
  const members = (householdDoc.exists && householdDoc.data().members) || [];
  const memberNames = new Map(members.map(m => [m.id, m.name]));

  // The asker's own synced Outlook calendar, with real titles. Google only holds a free/busy import of
  // it, so without this the answer can only say "Busy". Only the person asking is read, never someone else's.
  let askerName = null;
  const hiddenOutlookCalendars = new Set(Array.isArray(payload?.hiddenOutlookCalendarIds) ? payload.hiddenOutlookCalendarIds : []);
  let outlookEvents = [];
  let outlookFresh = false;
  if (caller.uid) {
    const [linkDoc, outlookDoc] = await Promise.all([
      db.collection('memberLinks').doc(caller.uid).get(),
      db.collection('outlookCalendarCache').doc(caller.uid).get()
    ]);
    askerName = linkDoc.exists ? memberNames.get(linkDoc.data().memberId) || null : null;
    const syncedAt = outlookDoc.exists ? new Date(outlookDoc.data().syncedAt || 0).getTime() : 0;
    // Work meetings are plentiful, so only the next two days are included, or they'd crowd out family events.
    const outlookHorizon = new Date(now.getTime() + 2 * 24 * 60 * 60 * 1000);
    if (Date.now() - syncedAt <= OUTLOOK_CACHE_MAX_AGE_MS) {
      outlookFresh = true;
      outlookEvents = (outlookDoc.data().events || [])
        .filter(e => !hiddenOutlookCalendars.has(e.calendarId))
        .filter(e => e.kind !== 'task' && !e.isPointInTime && (e.start?.dateTime || e.start?.date))
        .filter(e => new Date(e.start.dateTime || e.start.date) <= outlookHorizon)
        .map(e => ({ ...e, who: askerName }));
    }
  }

  const nowMin = nowMinutesInTz(now);
  // Once it's late in the evening, whatever was only about today (an all-day field trip, the day's
  // note) is history, not news; the rest of the context should be about what's still ahead.
  const DAY_OVER_MIN = 21 * 60;
  const dayIsOver = nowMin >= DAY_OVER_MIN;

  // Calendars the person has switched off on their device are as invisible to the assistant as to them.
  const hiddenCalendars = new Set(Array.isArray(payload?.hiddenCalendarIds) ? payload.hiddenCalendarIds : []);
  const cachedEvents = (calendarCacheDoc?.exists ? (calendarCacheDoc.data().events || []) : [])
    .filter(e => !hiddenCalendars.has(e.calendarId));
  // In-app events too (they know who they're for). Private ones belong to one person and this
  // context is shared with anyone chatting, so they're left out, as are tasks and repeating items.
  const appEvents = appEventsSnap.docs
    .map(d => d.data())
    .filter(e => !e.isPrivate && !e.repeat && e.kind !== 'task')
    .map(e => ({ ...e, who: e.memberId ? memberNames.get(e.memberId) : null }));
  const sortKey = e => (e.allDay ? new Date(`${e.allDayDateStr}T00:00:00`) : e.start);
  const calendarEvents = [...chatContext.cleanGoogleEvents(cachedEvents, outlookFresh), ...appEvents, ...outlookEvents]
    .map(e => {
      const isAllDay = !e.start?.dateTime;
      const startStr = e.start?.dateTime || e.start?.date;
      const endStr = e.end?.dateTime || e.end?.date || startStr;
      if (!startStr) return null;
      return {
        title: e.summary || 'Event',
        who: e.who || null,
        start: new Date(startStr),
        end: new Date(endStr),
        allDay: isAllDay,
        // All-day dates (e.g. "2026-09-20") carry no time zone. Parsing one with `new
        // Date(...)` reads it as UTC midnight, and converting that back through
        // America/Chicago for display would land on the previous day — so for all-day
        // events, keep the original calendar-day string instead of round-tripping it
        // through a Date object.
        allDayDateStr: isAllDay ? e.start.date : null,
        allDayEndStr: isAllDay ? (e.end?.date || e.start.date) : null
      };
    })
    // A timed event is gone once it ends; an all-day one lasts through its last day (its end date is exclusive).
    .filter(e => e && (e.allDay ? e.allDayEndStr > today : e.end >= now) && e.start <= horizon)
    // A one-day all-day event dated today (a field trip, a class day) is over by late evening.
    .filter(e => !(dayIsOver && e.allDay && e.allDayDateStr === today && e.allDayEndStr <= toDateStr(new Date(now.getTime() + 24 * 60 * 60 * 1000))))
    .sort((a, b) => sortKey(a) - sortKey(b))
    .slice(0, 40)
    .map(e => {
      const dateLabel = e.allDay ? e.allDayDateStr : toDateStr(e.start);
      const timeOf = d => d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: TIME_ZONE });
      const inProgress = !e.allDay && e.start <= now;
      const timeLabel = e.allDay ? '' : inProgress ? ` (happening now, until ${timeOf(e.end)})` : ` at ${timeOf(e.start)}`;
      // The weekday keeps the model from sliding a Monday/Wednesday program onto a Friday.
      const weekdayLabel = new Date(`${dateLabel}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' });
      return `${e.title}${e.who ? ` [${e.who}]` : ''} on ${weekdayLabel} ${dateLabel}${timeLabel}`;
    });

  // Fixed cutoffs since meal plans carry no specific time of their own — once the
  // day has moved past when a meal would happen, it's no longer actionable info.
  const MEAL_CUTOFF_MIN = { breakfast: 10 * 60, lunch: 14 * 60, dinner: 21 * 60 };

  // Fetched fresh on every chat turn (not just read from the once-daily 6am briefing
  // cache) so "what should I wear" reflects right-now conditions — the cached snapshot
  // can be hours stale by the time someone asks later in the day.
  let weatherSummary = null;
  try {
    weatherSummary = formatWeatherSummary(await fetchWeatherSnapshot(openWeatherApiKey.value()));
  } catch (err) {
    console.error('buildFamilyChatContext live weather error:', err);
  }

  let scheduleSummary = null;
  try {
    let schoolStatus, scheduleNote, dayNote, startTime, endTime, activities, lunchPlan, lunchMenuText, packedLunchIdea, breakfastIdea, dinnerIdea, weather;
    if (briefingDoc.exists) {
      ({ schoolStatus, scheduleNote, dayNote, startTime, endTime, activities, lunchPlan, lunchMenuText, packedLunchIdea, breakfastIdea, dinnerIdea, weather } = briefingDoc.data());
      // Fall back to this morning's cached reading only if the live fetch above failed.
      if (!weatherSummary && weather) {
        weatherSummary = formatWeatherSummary(weather);
      }
    } else {
      const schedule = await resolveScheduleForDate(db, today);
      ({ schoolStatus, scheduleNote, dayNote, startTime, endTime, lunchPlan } = schedule);
      activities = await fetchActivitiesForDate(schedule.icalUrls, today);
    }

    const endMin = parseHHmmToMinutes(endTime);
    const schoolEnded = endMin !== null && nowMin >= endMin;

    const parts = [];
    if (schoolStatus === 'no-school') {
      parts.push(`No school today${scheduleNote && !dayIsOver ? ` (${scheduleNote})` : ''}`);
    } else if (schoolStatus === 'early-release') {
      parts.push(schoolEnded
        ? 'Early release today — school has already let out'
        : `Early release today, out at ${formatTime12h(endTime)}${scheduleNote ? ` (${scheduleNote})` : ''}`);
    } else {
      parts.push(schoolEnded
        ? 'School already let out for today'
        : `School today ${formatTime12h(startTime)}-${formatTime12h(endTime)}`);
    }

    // Drop activities whose start time has already passed — an event earlier today
    // is no longer upcoming info, same as a fully past calendar event.
    const upcomingActivities = (activities || []).filter(a => {
      const activityMin = parseClockLabelToMinutes(a.time);
      return activityMin === null ? !dayIsOver : activityMin >= nowMin;
    });
    if (upcomingActivities.length) {
      parts.push(`Activities: ${upcomingActivities.map(a => (a.time ? `${a.title} at ${a.time}` : a.title)).join(', ')}`);
    }

    if (nowMin < MEAL_CUTOFF_MIN.breakfast && breakfastIdea) {
      parts.push(`Breakfast: ${breakfastIdea}`);
    }
    if (nowMin < MEAL_CUTOFF_MIN.lunch) {
      parts.push(lunchPlan === 'hot'
        ? `Lunch: ${lunchMenuText || 'hot lunch, menu not entered yet'}`
        : `Lunch: packed${packedLunchIdea ? ` — ${packedLunchIdea}` : ''}`);
    }
    if (nowMin < MEAL_CUTOFF_MIN.dinner && dinnerIdea) {
      parts.push(`Dinner: ${dinnerIdea}`);
    }
    // The day's note describes today's events (a field trip, picture day), so it's dropped once
    // school has let out or the evening is here.
    if (dayNote && !schoolEnded && !dayIsOver) {
      parts.push(`Note for today: ${dayNote}`);
    }

    scheduleSummary = parts.join('. ');
  } catch (err) {
    console.error('buildFamilyChatContext schedule error:', err);
  }

  // Where each person stands in their own regular day right now: a school or work day that's
  // already over is just "done", so the answer can lead with what's actually next for them.
  const weekday = new Date(`${today}T00:00:00`).getDay();
  const profileDocs = await Promise.all(
    members.map(m => db.collection('dayProfiles').doc(`${m.id}_${today}`).get())
  );
  // Once a person's day is over, what's next is usually tomorrow's start (their regular routine; a
  // calendar-derived change for tomorrow isn't known here, so it's worded as "usually").
  const tomorrowWeekday = (weekday + 1) % 7;
  const tomorrowStr = toDateStr(new Date(now.getTime() + 24 * 60 * 60 * 1000));
  const tomorrowProfileDocs = await Promise.all(
    members.map(m => db.collection('dayProfiles').doc(`${m.id}_${tomorrowStr}`).get())
  );
  const tomorrowStart = (m, i) => chatContext.tomorrowStartPhrase(
    m, tomorrowProfileDocs[i].exists ? tomorrowProfileDocs[i].data() : {}, tomorrowWeekday, formatTime12h
  );
  const pick = (stored, key, fallback) => (stored[key] !== undefined ? stored[key] : fallback);
  const peopleNextUp = members.map((m, i) => {
    const routine = m.routine || {};
    const stored = profileDocs[i].exists ? profileDocs[i].data() : {};
    if (m.kind === 'child') {
      const drop = pick(stored, 'dropOffTime', routine.dropOffTime);
      const pickUp = pick(stored, 'pickUpTime', routine.pickUpTime);
      const schoolDay = pick(stored, 'schoolDay', (routine.schoolDays || [1, 2, 3, 4, 5]).includes(weekday));
      if (!schoolDay) return `${m.name}: no school today${tomorrowStart(m, i)}`;
      if (!drop && !pickUp) return null;
      if (drop && nowMin < parseHHmmToMinutes(drop)) return `${m.name}: school drop-off at ${formatTime12h(drop)}${pickUp ? `, pick-up ${formatTime12h(pickUp)}` : ''}`;
      if (pickUp && nowMin < parseHHmmToMinutes(pickUp)) return `${m.name}: at school until pick-up at ${formatTime12h(pickUp)}`;
      return `${m.name}: school is done for today${tomorrowStart(m, i)}`;
    }
    if (m.kind === 'adult') {
      const start = pick(stored, 'startTime', routine.workStartTime);
      const stop = pick(stored, 'stopTime', routine.workStopTime);
      const workDay = pick(stored, 'workDay', (routine.workDays || []).includes(weekday));
      if (!workDay) return `${m.name}: not working today${tomorrowStart(m, i)}`;
      if (!start && !stop) return null;
      if (start && nowMin < parseHHmmToMinutes(start)) return `${m.name}: work starts at ${formatTime12h(start)}`;
      if (stop && nowMin < parseHHmmToMinutes(stop)) return `${m.name}: working until ${formatTime12h(stop)}`;
      return `${m.name}: work is done for today${tomorrowStart(m, i)}`;
    }
    return null;
  }).filter(Boolean);

  // Read from the profiles already fetched above, so the answer always reflects facts added since this morning's briefing.
  const specialFacts = members.flatMap((m, i) => {
    const facts = profileDocs[i].exists ? profileDocs[i].data().specialFacts : null;
    return (Array.isArray(facts) ? facts : []).filter(f => f && f.text).map(f => `${m.name}: ${f.text}`);
  });

  const nowLabel = now.toLocaleString('en-US', {
    weekday: 'long', hour: 'numeric', minute: '2-digit', timeZone: TIME_ZONE
  });

  // The backlog's undated tasks. A private one belongs to one person and this context is shared
  // with anyone chatting, so it can't reveal them without knowing who's asking.
  const todos = todosSnap.docs
    .map(d => d.data())
    .filter(t => t.scope !== 'private')
    .map(t => t.title)
    .slice(0, 20);

  // Open one-off tasks with a hard deadline (a private one is left out for the same reason as above),
  // soonest first, including any already past.
  const hardDeadlines = appEventsSnap.docs
    .map(d => d.data())
    .filter(t => t.kind === 'task' && t.hardDeadline && !t.repeat && !t.isPrivate && !Object.keys(t.completions || {}).length)
    .filter(t => daysBetweenDateStrs(today, t.hardDeadline) <= 60)
    .sort((a, b) => a.hardDeadline.localeCompare(b.hardDeadline))
    .slice(0, 15)
    .map(t => {
      const days = daysBetweenDateStrs(today, t.hardDeadline);
      const dayText = new Date(`${t.hardDeadline}T12:00:00Z`)
        .toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
      const when = days < 0 ? `OVERDUE since ${dayText}` : days === 0 ? 'due TODAY' : days === 1 ? `due tomorrow, ${dayText}` : `due ${dayText}, in ${days} days`;
      return `${t.summary || 'A task'} (${when})`;
    });

  const groceryDocs = grocerySnap.docs.map(d => d.data()).filter(g => g.name);
  const groceryItems = groceryDocs.filter(g => !g.completed).map(g => g.name).slice(0, 30);

  // A checked-off item was bought, so it should be in the house. Only recent ones count — a
  // months-old checkmark says nothing about what's in the pantry now — labeled with how long
  // ago, since milk from yesterday and milk from two weeks ago aren't the same thing.
  const pantryCutoff = now.getTime() - PANTRY_WINDOW_DAYS * 24 * 60 * 60 * 1000;
  const pantryItems = groceryDocs
    .filter(g => g.completed)
    .map(g => ({ name: g.name, boughtAt: new Date(g.updatedAt || g.createdAt || 0).getTime() }))
    .filter(g => g.boughtAt >= pantryCutoff)
    .sort((a, b) => b.boughtAt - a.boughtAt)
    .slice(0, 40)
    .map(g => {
      const days = Math.floor((now.getTime() - g.boughtAt) / (24 * 60 * 60 * 1000));
      return `${g.name} (bought ${days <= 0 ? 'today' : days === 1 ? 'yesterday' : `${days} days ago`})`;
    });

  // A date-bound alert ("field trip tomorrow") is history once its day has passed.
  const alerts = alertsSnap.docs.map(d => d.data()).filter(a => chatContext.alertIsCurrent(a, today)).map(a => a.message).filter(Boolean).slice(0, 10);
  const vehicles = vehicleMaintenance.summarizeVehiclesForChat({
    vehicles: vehiclesSnap.docs.map(d => ({ id: d.id, ...d.data() })),
    records: vehicleRecordsSnap.docs.map(d => ({ id: d.id, ...d.data() })),
    readings: odometerSnap.docs.map(d => ({ id: d.id, ...d.data() })),
    now
  });

  const notebook = chatContext.summarizeNotebookForChat(notesSnap.docs.map(d => d.data()), { memberNames });
  const restaurantDocs = restaurantsSnap.docs.map(d => d.data());
  const restaurants = chatContext.summarizeRestaurantsForChat(restaurantDocs);
  const restaurantOrders = chatContext.restaurantOrderLinks(restaurantDocs);

  const todayWeekday = now.toLocaleDateString('en-US', { weekday: 'long', timeZone: TIME_ZONE });

  const referenceDocs = await selectReferenceDocs(db, payload?.message);

  // The school lunch menu is one doc per date; the briefing above only carries today's.
  const upcomingDates = chatContext.upcomingDateStrs(today, 14);
  const lunchMenuDocs = await Promise.all(upcomingDates.map(d => db.collection('remi-lunch-menu').doc(d).get()));
  const lunchMenu = chatContext.summarizeLunchMenuForChat(
    lunchMenuDocs.filter(d => d.exists).map(d => ({ date: d.id, lunch: d.data().lunch }))
  );
  const upcomingDatesLine = chatContext.upcomingDatesLine(today, 14);

  return { today, todayWeekday, nowLabel, upcomingDatesLine, lunchMenu, peopleNextUp, specialFacts, weatherSummary, calendarEvents, scheduleSummary, todos, hardDeadlines, groceryItems, pantryItems, alerts, vehicles, notebook, restaurants, restaurantOrders, referenceDocs };
}

exports.orchestratedGenerate = onCall(
  // 512 MiB: the chat context loads several whole collections plus reference docs, and overran the 256 MiB default.
  { secrets: ['CLAUDE_API_KEY', 'OPEN_WEATHER_API_KEY'], memory: '512MiB' },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError('unauthenticated', 'Sign-in required');
    }

    const { featureType, payload, memberId } = request.data || {};
    const template = ORCHESTRATOR_TEMPLATES[featureType];
    if (!template) {
      throw new HttpsError('invalid-argument', `Unknown featureType: ${featureType}`);
    }

    const token = claudeApiKey.value();
    if (!token) {
      throw new HttpsError('internal', 'Claude API key not configured');
    }

    const db = admin.firestore();

    try {
      const context = template.usesMemory === false
        ? { facts: [], recentContext: [] }
        : await buildOrchestratorMemoryContext(db, memberId);

      if (template.buildContext) {
        Object.assign(context, await template.buildContext(db, payload || {}, { uid: request.auth.uid }));
      }

      const prompt = template.buildPrompt(payload || {}, context);
      const history = sanitizeConversationHistory(payload?.conversationHistory);
      const raw = await callClaude(token, prompt, template.maxTokens || 1024, history);
      const result = template.parseResponse(raw);
      // Chat answers cite saved documents as "[Doc N]"; make each one a link to that document.
      if (context.referenceDocs?.length && typeof result?.text === 'string') {
        result.text = chatContext.linkDocCitations(result.text, context.referenceDocs);
      }

      // Suggested restaurants carry "[Order N]" markers; make each one a one-tap link to order the best way.
      if (context.restaurantOrders?.length && typeof result?.text === 'string') {
        result.text = chatContext.linkOrderCitations(result.text, context.restaurantOrders);
      }

      let suggestionId = null;
      let suggestionIds = null;
      if (template.logSuggestion === 'items-field') {
        const items = Array.isArray(result.items) ? result.items : [];
        suggestionIds = await Promise.all(items.map(item => logAiSuggestion(db, {
          featureType,
          memberId,
          generatedContent: item,
          contextSnapshot: { payload: payload || {}, memory: loggableContext(context) }
        })));
      } else if (template.logSuggestion !== false) {
        suggestionId = await logAiSuggestion(db, {
          featureType,
          memberId,
          generatedContent: result,
          contextSnapshot: { payload: payload || {}, memory: loggableContext(context) }
        });
      }

      return { success: true, result, suggestionId, suggestionIds };
    } catch (err) {
      console.error(`orchestratedGenerate error (${featureType}):`, err);
      throw new HttpsError('internal', err.message || 'Failed to generate suggestion');
    }
  }
);

// ---------------------------------------------------------------------------
// Remi's Daily Briefing
// ---------------------------------------------------------------------------

const MPS_MENU_PAGE_URL = 'https://www.mpschools.org/departments/cws/menus';

/**
 * Finds this month's elementary "On-Site" lunch PDF on the MPS menus page.
 * The PDF's own URL changes every month (hashed finalsite.net path), so we
 * re-scrape the stable menus page each time rather than hardcoding a link.
 */
async function findOnSiteLunchPdfUrl() {
  const res = await fetch(MPS_MENU_PAGE_URL);
  if (!res.ok) {
    throw new Error(`MPS menu page fetch failed: ${res.status}`);
  }
  const html = await res.text();
  const $ = cheerio.load(html);

  let pdfUrl = null;
  $('section.fsElement').each((_, section) => {
    const heading = $(section).find('h2.fsElementTitle').first().text().trim();
    if (/lunch menus/i.test(heading)) {
      const link = $(section).find('a.fsResourceLink[data-resource-title="On-Site"]').first();
      if (link.length) {
        pdfUrl = link.attr('href');
      }
    }
  });
  return pdfUrl;
}

/**
 * Fetches and text-extracts the current On-Site lunch PDF, caching the raw result per month, then fills each
 * day's lunch into /remi-lunch-menu from it (see lunch-menu.js). A day someone entered by hand is never
 * overwritten, and a PDF that doesn't parse as the expected calendar fills nothing: showing no lunch beats
 * showing the wrong day's.
 */
/** Only a day with no entry, or one this same sync filled in before, may be written; a typed entry always wins. */
function lunchEntryIsWritable(existing) {
  return !existing || existing.source === 'auto-pdf';
}

/** Parses the cached PDF text into per-day lunches and saves the ones that may be written. */
async function fillLunchMenuFromSource(db, pdfUrl, text) {
  const when = lunchMenuParser.menuMonthFromSource(pdfUrl, text);
  if (!when) {
    console.warn(`fillLunchMenuFromSource: could not tell which month ${pdfUrl} covers.`);
    return;
  }
  const { entries, skipped, warnings } = lunchMenuParser.parseLunchMenuText(text, when);
  if (warnings.length) console.warn('fillLunchMenuFromSource:', warnings.join('; '));
  if (!entries.length) {
    console.warn('fillLunchMenuFromSource: nothing parsed, leaving the menu as it is.');
    return;
  }

  const refs = entries.map(e => db.collection('remi-lunch-menu').doc(e.date));
  const existing = await db.getAll(...refs);
  const batch = db.batch();
  let written = 0;
  entries.forEach((e, i) => {
    const current = existing[i].exists ? existing[i].data() : null;
    if (!lunchEntryIsWritable(current) || current?.lunch === e.lunch) return;
    batch.set(refs[i], { lunch: e.lunch, source: 'auto-pdf' });
    written++;
  });
  if (written) await batch.commit();
  console.log(`fillLunchMenuFromSource: ${written} of ${entries.length} day(s) written for ${when.year}-${when.month} (${skipped.length} skipped)`);
}

exports.syncLunchMenuSource = onSchedule(
  { schedule: '0 9 * * *', timeZone: 'America/Chicago' },
  async () => {
    const db = admin.firestore();
    try {
      const pdfUrl = await findOnSiteLunchPdfUrl();
      if (!pdfUrl) {
        console.warn('syncLunchMenuSource: could not find the On-Site lunch PDF link on the menu page.');
        return;
      }

      const pdfRes = await fetch(pdfUrl);
      if (!pdfRes.ok) {
        throw new Error(`Lunch menu PDF fetch failed: ${pdfRes.status}`);
      }
      const buf = Buffer.from(await pdfRes.arrayBuffer());

      const parser = new PDFParse({ data: buf });
      const { text } = await parser.getText();
      await parser.destroy();

      const now = new Date();
      const monthKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;

      await db.collection('remi-lunch-menu-source').doc(monthKey).set({
        pdfUrl,
        extractedText: text,
        fetchedAt: now.toISOString()
      });

      console.log(`syncLunchMenuSource: cached ${monthKey} menu source from ${pdfUrl}`);

      await fillLunchMenuFromSource(db, pdfUrl, text);
    } catch (err) {
      console.error('syncLunchMenuSource error:', err);
    }
  }
);

const TIME_ZONE = 'America/Chicago';

/** YYYY-MM-DD in the family's time zone; functions themselves run in UTC. */
function toDateStr(date) {
  return date.toLocaleDateString('en-CA', { timeZone: TIME_ZONE });
}

/**
 * The special facts stored for the day, per member: [{ memberId, name, texts }] for members that have
 * any. These are the things a person typed or the calendar surfaced ("Wear orange for Unity Day") that
 * every alert and summary for the day should carry.
 */
async function loadSpecialFactsForDate(db, members, dateStr) {
  const docs = await Promise.all(members.map(m => db.collection('dayProfiles').doc(`${m.id}_${dateStr}`).get()));
  const out = [];
  members.forEach((m, i) => {
    const facts = docs[i].exists ? docs[i].data().specialFacts : null;
    const texts = (Array.isArray(facts) ? facts : []).map(f => String(f && f.text || '').trim()).filter(Boolean);
    if (texts.length) out.push({ memberId: m.id, name: m.name, texts });
  });
  return out;
}

/** An AI-prompt note: the parent's note plus any special facts, so ideas for the day follow them. */
function noteWithFacts(dayNote, facts) {
  return [dayNote, ...(facts || [])].filter(Boolean).join('. ') || null;
}

/**
 * Resolves the effective schedule for a given date from the recurring
 * settings doc plus any per-date exception.
 */
async function resolveScheduleForDate(db, dateStr) {
  const settingsDoc = await db.collection('remi-schedule').doc('settings').get();
  const settings = settingsDoc.exists ? settingsDoc.data() : {};
  const schoolDays = settings.schoolDays || [1, 2, 3, 4, 5];
  const defaultStartTime = settings.schoolStartTime || '08:00';
  const defaultEndTime = settings.schoolEndTime || '14:30';
  const defaultLunchPlan = settings.defaultLunchPlan || 'hot';

  // Once the schedule has been migrated, the member's routine plus that day's profile is the source
  // of truth; before then (or if the member has since been removed) the legacy exceptions apply.
  let day = null;
  let specialFacts = [];
  if (settings.memberId && settings.exceptionsMigrated) {
    const [householdDoc, profileDoc] = await Promise.all([
      db.collection('household').doc('main').get(),
      db.collection('dayProfiles').doc(`${settings.memberId}_${dateStr}`).get()
    ]);
    const member = ((householdDoc.exists && householdDoc.data().members) || [])
      .find(m => m.id === settings.memberId && m.kind === 'child');
    if (member) {
      const routine = member.routine || {};
      const stored = profileDoc.exists ? profileDoc.data() : {};
      specialFacts = (Array.isArray(stored.specialFacts) ? stored.specialFacts : [])
        .map(f => String(f && f.text || '').trim()).filter(Boolean);
      day = {
        schoolDays: routine.schoolDays || schoolDays,
        startTime: stored.dropOffTime !== undefined ? stored.dropOffTime : routine.dropOffTime,
        endTime: stored.pickUpTime !== undefined ? stored.pickUpTime : routine.pickUpTime,
        regularEndTime: routine.pickUpTime || defaultEndTime,
        noSchool: stored.schoolDay === false,
        title: stored.dayTitle,
        note: stored.dayNote,
        lunchPlan: (stored.schoolMeals && stored.schoolMeals.lunch)
          || (routine.schoolMeals && routine.schoolMeals.lunch)
      };
    }
  }
  if (!day) {
    const exceptionDoc = await db.collection('remi-schedule-exceptions').doc(dateStr).get();
    const exception = exceptionDoc.exists ? exceptionDoc.data() : {};
    day = {
      schoolDays,
      startTime: exception.startTimeOverride,
      endTime: exception.endTimeOverride,
      regularEndTime: defaultEndTime,
      noSchool: exception.noSchool === true,
      title: exception.title,
      note: exception.note,
      lunchPlan: exception.lunchPlan || (exception.packLunch ? 'pack' : undefined)
    };
  }

  const weekday = new Date(`${dateStr}T00:00:00`).getDay();
  const noSchool = day.noSchool || !day.schoolDays.includes(weekday);

  const startTime = day.startTime || defaultStartTime;
  const endTime = day.endTime || day.regularEndTime;

  // 'early-release' means dismissal is earlier than usual — a different start time alone
  // (earlier or later) is still a regular school day, just at another hour.
  let schoolStatus = 'school';
  if (noSchool) {
    schoolStatus = 'no-school';
  } else if (endTime < day.regularEndTime) {
    schoolStatus = 'early-release';
  }

  // A short label for display lines ("No school — School pride day"); the longer free-text
  // note is kept separately as dayNote for the AI prompts. Older exceptions only had a
  // short note, so it doubles as the label when there's no title.
  const rawNote = (day.note || '').trim();
  const title = (day.title || '').trim() || (rawNote && rawNote.length <= 60 ? rawNote : '');
  const lunchPlan = day.lunchPlan || defaultLunchPlan;

  // calendarIcalUrl is the pre-multi-calendar setting and is still honored.
  const icalUrls = (settings.calendarIcalUrls || [])
    .concat(settings.calendarIcalUrl ? [settings.calendarIcalUrl] : [])
    .map(url => (url || '').trim())
    .filter(Boolean);

  return {
    schoolStatus,
    scheduleNote: title || null,
    dayNote: rawNote || null,
    specialFacts,
    startTime: noSchool ? null : startTime,
    endTime: noSchool ? null : endTime,
    // True only when a drop-off time was actually entered (not the built-in 8:00 fallback), and when
    // the schedule settings exist at all — the push alert leaves out what it would only be guessing.
    startTimeKnown: Boolean(day.startTime || settings.schoolStartTime),
    scheduleKnown: settingsDoc.exists,
    lunchPlan,
    icalUrls: Array.from(new Set(icalUrls))
  };
}

/** Turns a fetchWeatherSnapshot() (or cached briefing) weather object into a short prompt-ready summary. */
function formatWeatherSummary(weather) {
  if (!weather) return null;
  const rangeText = (weather.highF !== undefined && weather.lowF !== undefined)
    ? ` (high ${weather.highF}°F, low ${weather.lowF}°F)`
    : '';
  const precipText = weather.maxPrecipChance ? `, ${weather.maxPrecipChance}% chance of precipitation` : '';
  return `${weather.tempF}°F and ${weather.description}, feels like ${weather.feelsLike}°F${rangeText}${precipText}`;
}

async function fetchWeatherSnapshot(apiKey) {
  const url = `https://api.openweathermap.org/data/2.5/weather?zip=55410,US&units=imperial&appid=${apiKey}`;
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Weather fetch failed: ${res.status}`);
  }
  const data = await res.json();
  const snapshot = {
    tempF: Math.round(data.main.temp),
    feelsLike: Math.round(data.main.feels_like),
    conditions: data.weather[0].main,
    description: data.weather[0].description,
    fetchedAt: new Date().toISOString()
  };

  try {
    Object.assign(snapshot, await fetchDayForecast(apiKey));
  } catch (err) {
    console.error('fetchWeatherSnapshot forecast error:', err);
  }

  return snapshot;
}

/** Summarizes the rest of today from the 3-hour forecast so suggestions can reason ahead. */
async function fetchDayForecast(apiKey) {
  const url = `https://api.openweathermap.org/data/2.5/forecast?zip=55410,US&units=imperial&appid=${apiKey}`;
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Forecast fetch failed: ${res.status}`);
  }
  const data = await res.json();
  const today = toDateStr(new Date());

  const slots = (data.list || [])
    .map(entry => ({
      date: toDateStr(new Date(entry.dt * 1000)),
      hour: Number(new Date(entry.dt * 1000).toLocaleString('en-US', { hour: 'numeric', hourCycle: 'h23', timeZone: TIME_ZONE })),
      tempF: Math.round(entry.main.temp),
      pop: Math.round((entry.pop || 0) * 100),
      clouds: entry.clouds?.all,
      description: entry.weather?.[0]?.description || ''
    }))
    .filter(slot => slot.date === today);

  if (slots.length === 0) return {};

  const partOf = (hour) => (hour < 12 ? 'morning' : hour < 17 ? 'afternoon' : 'evening');
  const periods = {};
  for (const slot of slots) {
    const part = partOf(slot.hour);
    if (!periods[part]) {
      periods[part] = { part, tempF: slot.tempF, pop: slot.pop, description: slot.description };
    } else {
      periods[part].pop = Math.max(periods[part].pop, slot.pop);
      periods[part].tempF = Math.max(periods[part].tempF, slot.tempF);
    }
  }

  // Cloud cover over the waking day (6am-8pm), so a clear night doesn't make a gray day look sunny.
  const daytime = slots.filter(slot => slot.hour >= 6 && slot.hour <= 20 && typeof slot.clouds === 'number');
  const cloudCoverPct = daytime.length
    ? Math.round(daytime.reduce((sum, slot) => sum + slot.clouds, 0) / daytime.length)
    : undefined;

  return {
    ...(cloudCoverPct !== undefined && { cloudCoverPct }),
    highF: Math.max(...slots.map(s => s.tempF)),
    lowF: Math.min(...slots.map(s => s.tempF)),
    maxPrecipChance: Math.max(...slots.map(s => s.pop)),
    periods: Object.values(periods)
  };
}

/** Reads events for a specific date from each calendar's secret iCal URL (no OAuth needed). */
async function fetchActivitiesForDate(icalUrls, dateStr) {
  const urls = (icalUrls || []).filter(Boolean);
  if (urls.length === 0) return [];

  const perCalendar = await Promise.all(urls.map(async (icalUrl) => {
    try {
      const events = await ical.async.fromURL(icalUrl);
      const activities = [];
      for (const key of Object.keys(events)) {
        const ev = events[key];
        if (ev.type !== 'VEVENT' || !ev.start) continue;
        const start = new Date(ev.start);
        const isAllDay = ev.datetype === 'date';
        // All-day values carry no time zone, so they're compared as the plain UTC date.
        const eventDateStr = isAllDay ? start.toISOString().split('T')[0] : toDateStr(start);
        if (eventDateStr !== dateStr) continue;
        activities.push({
          start: isAllDay ? null : start.getTime(),
          title: ev.summary || 'Event',
          time: isAllDay ? null : start.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: TIME_ZONE })
        });
      }
      return activities;
    } catch (err) {
      console.error(`fetchActivitiesForDate error for ${icalUrl}:`, err);
      return [];
    }
  }));

  return perCalendar
    .flat()
    .sort((a, b) => (a.start ?? -1) - (b.start ?? -1))
    .map(({ start, ...activity }) => activity);
}

/**
 * Builds (and caches) the full daily briefing for a date: schedule status,
 * weather, calendar activities, lunch plan/menu, and short AI suggestions
 * for what to wear, what to pack, and what to make for breakfast.
 */
/** Appends an "avoid repeating" clause when a previous suggestion is provided, so refreshing a single card gets variety. */
function avoidClause(previous) {
  return previous ? ` Don't repeat this previous suggestion: "${previous}".` : '';
}

/** Passes a parent's free-text note for the day into a prompt, so things like a dress-up theme aren't ignored. */
function dayNoteClause(dayNote) {
  return dayNote
    ? ` The parent left this note about today: "${dayNote}". Follow it wherever it's relevant (for example a ` +
      `required outfit or lunch instruction) and ignore the parts that aren't.`
    : '';
}

/** Extracts and parses the first {...} JSON object found in a model response. */
function extractJson(text) {
  const match = text.match(/\{[\s\S]*\}/);
  if (!match) {
    throw new Error(`No JSON object found in model response: ${text.slice(0, 200)}`);
  }
  return JSON.parse(match[0]);
}

/** Extracts and parses the first [...] JSON array found in a model response. */
function extractJsonArray(text) {
  const match = text.match(/\[[\s\S]*\]/);
  if (!match) {
    throw new Error(`No JSON array found in model response: ${text.slice(0, 200)}`);
  }
  return JSON.parse(match[0]);
}

/**
 * Logs an AI-generated suggestion to the aiSuggestions collection so its outcome
 * (accepted/edited/rejected) can be tracked and later mined for learned patterns.
 */
async function logAiSuggestion(db, { featureType, memberId, generatedContent, contextSnapshot }) {
  const suggestion = {
    featureType,
    generatedContent,
    contextSnapshot,
    status: 'pending',
    createdAt: new Date().toISOString()
  };
  if (memberId) suggestion.memberId = memberId;
  const ref = await db.collection('aiSuggestions').add(suggestion);
  return ref.id;
}

/** Marks a previously-logged suggestion rejected — used when a facet is explicitly regenerated. */
async function rejectAiSuggestion(db, suggestionId) {
  if (!suggestionId) return;
  try {
    await db.collection('aiSuggestions').doc(suggestionId).update({ status: 'rejected' });
  } catch (err) {
    console.error('rejectAiSuggestion error:', err);
  }
}

/**
 * Generates the "what should Remi wear" reasoning. This runs at 7:30 AM for the scheduled
 * push, before Remi is actually dressed and out the door — so the outfit must be reasoned
 * from the forecast for when he'll actually be outside (school hours, plus any later
 * activity), not from the "right now" reading at push time, which is given as background only.
 */
async function generateClothingIdea(claudeToken, weather, previous, context = {}) {
  const { startTime, endTime, activities, dayNote } = context;
  const forecastLine = (weather.periods || [])
    .map(p => `${p.part}: ${p.tempF}°F, ${p.description}, ${p.pop}% chance of precipitation`)
    .join('; ');

  const nowLabel = new Date().toLocaleString('en-US', {
    weekday: 'long', hour: 'numeric', minute: '2-digit', timeZone: TIME_ZONE
  });
  const outLine = startTime
    ? `Remi will be out for school roughly ${formatTime12h(startTime)}–${formatTime12h(endTime)}`
    : 'Remi has no school today';
  const activityLine = (activities || []).length
    ? `, and has ${activities.map(a => a.time ? `${a.title} at ${a.time}` : a.title).join(', ')} later`
    : '';

  const raw = await callClaude(
    claudeToken,
    `You're helping a parent get their 6-year-old son Remi (1st grade) dressed for the day.\n\n` +
    `It's currently ${nowLabel}. Only advise for the time still ahead today — hours that have already passed ` +
    `don't matter (if school has already started, focus on the trip home or any later activity, and don't ` +
    `re-tell him how to dress for the morning).\n` +
    `${outLine}${activityLine}.\n` +
    `Today's forecast${weather.highF ? ` — high ${weather.highF}°F, low ${weather.lowF}°F` : ''}` +
    `${forecastLine ? `: ${forecastLine}` : ''}.\n` +
    `(Right now: ${weather.tempF}°F, feels like ${weather.feelsLike}°F, ${weather.description} — for ` +
    `background only; base the outfit on the forecast for when he'll actually be out, not this reading.)\n\n` +
    `Respond with ONLY a JSON object of the exact shape {"reasoning": "..."} — no other text. The ` +
    `"reasoning" value should be 2-3 conversational sentences telling the parent what Remi should wear, ` +
    `reasoning out loud from the forecast for the hours he'll actually be outside (mention specific rain ` +
    `chances or times of day when they matter). Lead with whatever the weather actually calls for — a ` +
    `jacket, rain gear, sun protection — then cover the basics like top, bottom, and footwear. Mention ` +
    `extras like sunglasses, a hat, or gloves only if the forecast justifies them. Refer to him as Remi. ` +
    `Warm and casual, like a text from a partner.${dayNoteClause(dayNote)}${avoidClause(previous)}`,
    350
  );

  return extractJson(raw);
}

async function generatePackedLunchIdea(claudeToken, previous, dayNote) {
  const raw = await callClaude(
    claudeToken,
    `Respond with ONLY a JSON object of the exact shape {"dish": "..."} — no other text. The "dish" value ` +
    `should suggest ONE simple, kid-friendly packed lunch for a 6-year-old with no dietary restrictions, ` +
    `for a school lunchbox. Max 20 words.${dayNoteClause(dayNote)}${avoidClause(previous)}`,
    150
  );

  return extractJson(raw);
}

async function generateBreakfastIdea(claudeToken, previous, dayNote) {
  const raw = await callClaude(
    claudeToken,
    `Respond with ONLY a JSON object of the exact shape {"dish": "..."} — no other text. The "dish" value ` +
    `should suggest ONE quick, kid-friendly breakfast idea for a 6-year-old before school, no dietary ` +
    `restrictions, ready in under 10 minutes. Max 18 words.${dayNoteClause(dayNote)}${avoidClause(previous)}`,
    150
  );

  return extractJson(raw);
}

async function generateDinnerIdea(claudeToken, previous, dayNote) {
  const raw = await callClaude(
    claudeToken,
    `Respond with ONLY a JSON object of the exact shape {"dish": "..."} — no other text. The "dish" value ` +
    `should suggest ONE simple, kid-friendly dinner idea for a 6-year-old with no dietary restrictions, ` +
    `easy enough for a busy weeknight. Max 20 words.${dayNoteClause(dayNote)}${avoidClause(previous)}`,
    150
  );

  return extractJson(raw);
}

async function buildBriefing(dateStr, claudeToken, weatherKey) {
  const db = admin.firestore();
  const docRef = db.collection('remi-daily-briefing').doc(dateStr);

  // If a briefing already exists for this date, this call is regenerating it (rather than
  // a fresh day's first run) — the old suggestions get marked rejected once new ones land.
  const existingSnap = await docRef.get();
  const existing = existingSnap.exists ? existingSnap.data() : null;

  const schedule = await resolveScheduleForDate(db, dateStr);

  const lunchDoc = await db.collection('remi-lunch-menu').doc(dateStr).get();
  const lunchMenuText = lunchDoc.exists ? (lunchDoc.data().lunch || null) : null;

  let weather = null;
  try {
    weather = await fetchWeatherSnapshot(weatherKey);
  } catch (err) {
    console.error('buildBriefing weather error:', err);
  }

  const activities = await fetchActivitiesForDate(schedule.icalUrls, dateStr);
  // No point suggesting a school outfit on a day Remi has nothing on the calendar.
  const isGoingOut = schedule.schoolStatus !== 'no-school' || activities.length > 0;

  let clothingIdea = null;
  let clothingSuggestionId = null;
  let packedLunchIdea = null;
  let packedLunchSuggestionId = null;
  let breakfastIdea = null;
  let breakfastSuggestionId = null;
  let dinnerIdea = null;
  let dinnerSuggestionId = null;

  if (claudeToken && weather && isGoingOut) {
    try {
      const idea = await generateClothingIdea(claudeToken, weather, existing?.clothingIdea, {
        startTime: schedule.startTime,
        endTime: schedule.endTime,
        activities,
        dayNote: noteWithFacts(schedule.dayNote, schedule.specialFacts)
      });
      clothingIdea = idea.reasoning;
      await rejectAiSuggestion(db, existing?.clothingSuggestionId);
      clothingSuggestionId = await logAiSuggestion(db, {
        featureType: 'remi-clothing',
        generatedContent: idea,
        contextSnapshot: { date: dateStr, weather }
      });
    } catch (err) {
      console.error('buildBriefing clothingIdea error:', err);
    }
  }

  if (claudeToken && schedule.lunchPlan === 'pack') {
    try {
      const idea = await generatePackedLunchIdea(claudeToken, existing?.packedLunchIdea, noteWithFacts(schedule.dayNote, schedule.specialFacts));
      packedLunchIdea = idea.dish;
      await rejectAiSuggestion(db, existing?.packedLunchSuggestionId);
      packedLunchSuggestionId = await logAiSuggestion(db, {
        featureType: 'remi-packed-lunch',
        generatedContent: idea,
        contextSnapshot: { date: dateStr }
      });
    } catch (err) {
      console.error('buildBriefing packedLunchIdea error:', err);
    }
  }

  if (claudeToken) {
    try {
      const idea = await generateBreakfastIdea(claudeToken, existing?.breakfastIdea, noteWithFacts(schedule.dayNote, schedule.specialFacts));
      breakfastIdea = idea.dish;
      await rejectAiSuggestion(db, existing?.breakfastSuggestionId);
      breakfastSuggestionId = await logAiSuggestion(db, {
        featureType: 'remi-breakfast',
        generatedContent: idea,
        contextSnapshot: { date: dateStr }
      });
    } catch (err) {
      console.error('buildBriefing breakfastIdea error:', err);
    }
  }

  if (claudeToken) {
    try {
      const idea = await generateDinnerIdea(claudeToken, existing?.dinnerIdea, noteWithFacts(schedule.dayNote, schedule.specialFacts));
      dinnerIdea = idea.dish;
      await rejectAiSuggestion(db, existing?.dinnerSuggestionId);
      dinnerSuggestionId = await logAiSuggestion(db, {
        featureType: 'remi-dinner',
        generatedContent: idea,
        contextSnapshot: { date: dateStr }
      });
    } catch (err) {
      console.error('buildBriefing dinnerIdea error:', err);
    }
  }

  const briefing = {
    date: dateStr,
    schoolStatus: schedule.schoolStatus,
    scheduleNote: schedule.scheduleNote,
    dayNote: schedule.dayNote,
    specialFacts: schedule.specialFacts,
    startTime: schedule.startTime,
    endTime: schedule.endTime,
    startTimeKnown: schedule.startTimeKnown,
    scheduleKnown: schedule.scheduleKnown,
    weather,
    clothingIdea,
    clothingSuggestionId,
    activities,
    lunchPlan: schedule.lunchPlan,
    lunchMenuText,
    packedLunchIdea,
    packedLunchSuggestionId,
    breakfastIdea,
    breakfastSuggestionId,
    dinnerIdea,
    dinnerSuggestionId,
    generatedAt: new Date().toISOString()
  };

  await docRef.set(briefing);
  return briefing;
}

/** "08:00" -> "8:00 AM" */
function formatTime12h(hhmm) {
  if (!hhmm) return '';
  const [hours, minutes] = hhmm.split(':').map(Number);
  const period = hours >= 12 ? 'PM' : 'AM';
  const hour12 = hours % 12 === 0 ? 12 : hours % 12;
  return `${hour12}:${String(minutes).padStart(2, '0')} ${period}`;
}

/** "08:00" -> "8:00am" — lowercase and unspaced, the way the push alert writes times. */
function pushTime(hhmmOrLabel) {
  const label = /^\d{1,2}:\d{2}$/.test(hhmmOrLabel || '') ? formatTime12h(hhmmOrLabel) : String(hhmmOrLabel || '');
  return label.replace(/\s*([AP])M/i, (_, p) => `${p.toLowerCase()}m`);
}

/** ☀️ sunny (under 20% cloud cover), 🌤️ partly cloudy/sunny (20-60%), ☁️ cloudy or overcast (over 60%). */
function weatherEmoji(weather) {
  const cover = weather.cloudCoverPct;
  if (cover === undefined) {
    if (weather.conditions === 'Clear') return '☀️';
    if (weather.conditions === 'Clouds' && /few|scattered/i.test(weather.description || '')) return '🌤️';
    return '☁️';
  }
  if (cover < 20) return '☀️';
  if (cover <= 60) return '🌤️';
  return '☁️';
}

/** "☁️ 48°→65°  ☔️ 40%" — the day's low-to-high and rain chance (shown even at 0%); null when the forecast is missing. */
function pushWeatherLine(weather) {
  if (!weather || weather.lowF === undefined || weather.highF === undefined || weather.maxPrecipChance === undefined) return null;
  return `${weatherEmoji(weather)} ${weather.lowF}°→${weather.highF}°  ☔️ ${weather.maxPrecipChance}%`;
}

/** A synced Outlook calendar older than this can't vouch for "no meetings" — events may have been added since. */
const OUTLOOK_CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * The earliest timed (non-task, non-point) event on a date from a person's synced Outlook calendar,
 * as "HH:mm". Returns undefined when there's no recent synced copy to look at (so the caller can
 * tell "can't see the calendar" apart from null, "looked and found nothing").
 */
async function firstTimedEventTime(db, uid, dateStr) {
  const snap = await db.collection('outlookCalendarCache').doc(uid).get();
  if (!snap.exists) return undefined;
  const cache = snap.data();
  const syncedAt = new Date(cache.syncedAt || 0).getTime();
  if (!(Date.now() - syncedAt <= OUTLOOK_CACHE_MAX_AGE_MS)) return undefined;
  const times = (cache.events || [])
    .filter(e => e.start?.dateTime && !e.isPointInTime && e.kind !== 'task' && toDateStr(new Date(e.start.dateTime)) === dateStr)
    .map(e => new Date(e.start.dateTime).toLocaleTimeString('en-GB', { timeZone: TIME_ZONE, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }))
    .sort();
  return times[0] || null;
}

/**
 * "You: ..." for the person who owns the device: their first meeting on a work day, or their first
 * calendar appointment on a day off. Null when the account isn't linked to an adult member or their
 * calendar can't be read — better no line than a false "no meetings".
 */
async function buildYouLine(db, uid, members, dateStr) {
  if (!uid) return null;
  const link = await db.collection('memberLinks').doc(uid).get();
  const member = link.exists ? members.find(m => m.id === link.data().memberId) : null;
  if (!member || member.kind !== 'adult') return null;

  const first = await firstTimedEventTime(db, uid, dateStr);
  if (first === undefined) return null;

  const profile = await db.collection('dayProfiles').doc(`${member.id}_${dateStr}`).get();
  const stored = profile.exists ? profile.data() : {};
  const weekday = new Date(`${dateStr}T00:00:00`).getDay();
  const workDay = stored.workDay !== undefined ? stored.workDay : (member.routine?.workDays || []).includes(weekday);

  if (workDay) return first ? `You: first meeting at ${pushTime(first)}` : 'You: no meetings on your calendar';
  return first ? `You: first calendar app't at ${pushTime(first)}` : 'You: nothing on your calendar today';
}

/**
 * "Remi: normal dropoff by 9:00am", "earlier dropoff by 8:15am", or "no school today!". Null when
 * the schedule isn't known well enough to say — better no line than a wrong one. Without a known
 * regular drop-off time to compare against, it says just "dropoff by 9:00am".
 */
function buildChildLine(briefing, childName, normalDropOff) {
  if (!briefing.scheduleKnown) return null;
  if (briefing.schoolStatus === 'no-school') return `${childName}: no school today!`;
  if (!briefing.startTimeKnown || !briefing.startTime) return null;
  const time = pushTime(briefing.startTime);
  let kind = '';
  if (normalDropOff) {
    kind = briefing.startTime < normalDropOff ? 'earlier ' : briefing.startTime > normalDropOff ? 'later ' : 'normal ';
  }
  const early = briefing.schoolStatus === 'early-release' ? ` · early release ${pushTime(briefing.endTime)}` : '';
  return `${childName}: ${kind}dropoff by ${time}${early}`;
}

/** The child's regular drop-off time ("HH:mm") and name, from the household member the schedule belongs to. */
async function loadChildForPush(db) {
  const [settingsDoc, householdDoc] = await Promise.all([
    db.collection('remi-schedule').doc('settings').get(),
    db.collection('household').doc('main').get()
  ]);
  const settings = settingsDoc.exists ? settingsDoc.data() : {};
  const members = (householdDoc.exists && householdDoc.data().members) || [];
  const child = members.find(m => m.id === settings.memberId && m.kind === 'child');
  return {
    members,
    name: child?.name || 'Remi',
    // Unset means unknown — no guessing at a "normal" time to compare today's against.
    normalDropOff: child?.routine?.dropOffTime || settings.schoolStartTime || null
  };
}

/** "📌 Remi: Wear orange for Unity Day" — one line per special fact for the day, across the household. */
function specialFactLines(factsByMember) {
  return factsByMember.flatMap(m => m.texts.map(text => `📌 ${m.name}: ${text}`));
}

/** The alert body: the day's special facts, the owner's day, Remi's drop-off, the weather, and a packed-lunch reminder when needed. */
function composePushBody({ youLine, childLine, briefing, childName, factLines = [] }) {
  // Special facts lead: they're the things most likely to be missed (a spirit-day color, a permission slip).
  const lines = [...factLines, youLine, childLine, pushWeatherLine(briefing.weather)];
  if (briefing.schoolStatus !== 'no-school' && briefing.lunchPlan === 'pack') {
    lines.push(`🥪 ${childName} needs a packed lunch today!`);
  }
  return lines.filter(Boolean).join('\n');
}

/**
 * Builds today's briefing and pushes a summary to all registered devices.
 * Runs every morning at 7:30 AM Central Time.
 */
exports.dailyRemiBriefing = onSchedule(
  { schedule: '30 7 * * *', timeZone: 'America/Chicago', secrets: ['CLAUDE_API_KEY', 'OPEN_WEATHER_API_KEY'] },
  async () => {
    const db = admin.firestore();
    const dateStr = toDateStr(new Date());

    const briefing = await buildBriefing(dateStr, claudeApiKey.value(), openWeatherApiKey.value());

    const tokensSnap = await db.collection('fcm-tokens').get();
    if (tokensSnap.empty) {
      console.log('dailyRemiBriefing: no FCM tokens registered — skipping push.');
      return;
    }

    // Each person's alert opens with their own "You:" line, so devices are grouped by account.
    const tokensByUid = new Map();
    tokensSnap.docs.forEach(doc => {
      const { token, uid } = doc.data();
      if (!token) return;
      const key = uid || '';
      tokensByUid.set(key, (tokensByUid.get(key) || []).concat(token));
    });

    const child = await loadChildForPush(db);
    const childLine = buildChildLine(briefing, child.name, child.normalDropOff);
    let factLines = [];
    try {
      factLines = specialFactLines(await loadSpecialFactsForDate(db, child.members.filter(m => m.kind), dateStr));
    } catch (err) {
      console.error('dailyRemiBriefing: could not load special facts:', err);
    }

    let sent = 0;
    let total = 0;
    for (const [uid, tokens] of tokensByUid) {
      let youLine = null;
      try {
        youLine = await buildYouLine(db, uid, child.members, dateStr);
      } catch (err) {
        console.error('dailyRemiBriefing: could not build the You line:', err);
      }
      const body = composePushBody({ youLine, childLine, briefing, childName: child.name, factLines });
      sent += await sendPushToTokens(db, tokens, { title: 'Today', body });
      total += tokens.length;
    }
    console.log(`dailyRemiBriefing: sent ${sent}/${total} notifications.`);
  }
);

/**
 * Pushes tomorrow's special facts the night before, and leaves a matching in-app banner, so "wear
 * orange" is known while there's still time to find the shirt. Nothing is sent for a day with no facts.
 * The banner has a fixed id per date, so a retried run neither duplicates it nor pushes twice.
 */
async function sendEveningSpecialFacts(db, now = new Date()) {
  const tomorrow = toDateStr(new Date(now.getTime() + 24 * 60 * 60 * 1000));
  const householdDoc = await db.collection('household').doc('main').get();
  const members = ((householdDoc.exists && householdDoc.data().members) || []).filter(m => m.kind);
  const lines = specialFactLines(await loadSpecialFactsForDate(db, members, tomorrow));
  if (!lines.length) return { sent: 0 };

  const ref = db.collection('notifications').doc(`dayFacts_${tomorrow}`);
  if ((await ref.get()).exists) return { sent: 0, alreadySent: true };
  const title = 'Tomorrow';
  const body = lines.join('\n');
  await ref.set({
    title, body, itemId: tomorrow, itemKind: 'facts', date: tomorrow,
    targetUid: 'family', dismissedBy: [], createdAt: now.toISOString()
  });
  const tokens = await fcmTokensFor(db, null);
  const sent = tokens.length ? await sendPushToTokens(db, tokens, { title, body }) : 0;
  console.log(`eveningSpecialFacts: ${lines.length} fact(s) for ${tomorrow}, pushed to ${sent}/${tokens.length} device(s).`);
  return { sent };
}

/** 10:00 PM Central every night. */
exports.eveningSpecialFacts = onSchedule(
  { schedule: '0 22 * * *', timeZone: TIME_ZONE },
  async () => {
    await sendEveningSpecialFacts(admin.firestore());
  }
);

// ---------------------------------------------------------------------------
// Task push alerts: "push if this task isn't complete by [time]"
// ---------------------------------------------------------------------------

/** Whole days from one "YYYY-MM-DD" date to another. */
function daysBetweenDateStrs(from, to) {
  return Math.round((Date.UTC(...to.split('-').map((n, i) => i === 1 ? n - 1 : +n)) -
    Date.UTC(...from.split('-').map((n, i) => i === 1 ? n - 1 : +n))) / 86400000);
}

/** Server-side twin of occurrenceStartsOn in src/app/utils/recurrence.ts, on "YYYY-MM-DD" strings. */
function occurrenceStartsOnDate(startStr, rule, dayStr) {
  const diff = daysBetweenDateStrs(startStr, dayStr);
  if (diff < 0) return false;
  const interval = Math.max(1, Math.floor(rule.interval) || 1);
  if (rule.unit === 'day') return diff % interval === 0;
  if (rule.unit === 'week') return diff % (7 * interval) === 0;
  if (rule.unit === 'month') {
    const [sy, sm, sd] = startStr.split('-').map(Number);
    const [dy, dm, dd] = dayStr.split('-').map(Number);
    return ((dy - sy) * 12 + (dm - sm)) % interval === 0 && dd === sd;
  }
  return false;
}

/** A "YYYY-MM-DD" date plus one repeat interval (a month-end clamps to the shorter month's last day). */
function addIntervalToDateStr(dateStr, rule) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const n = Math.max(1, Math.floor(rule.interval) || 1);
  let date;
  if (rule.unit === 'month') {
    const lastOfMonth = new Date(Date.UTC(y, m - 1 + n + 1, 0)).getUTCDate();
    date = new Date(Date.UTC(y, m - 1 + n, Math.min(d, lastOfMonth)));
  } else {
    date = new Date(Date.UTC(y, m - 1, d + (rule.unit === 'week' ? 7 * n : n)));
  }
  return date.toISOString().slice(0, 10);
}

/**
 * The date a task's open occurrence is due, or null if it has none. Mirrors the app's checklist:
 * an all-day repeat set to "keep until done" (the default for older ones) has one open occurrence,
 * due one interval after it was last completed; any other repeat follows its fixed schedule.
 */
function taskDueDate(task, startStr, today) {
  if (!task.repeat) return startStr;
  const rolling = !task.start?.dateTime && (task.repeat.mode ?? 'rolling') === 'rolling';
  if (rolling) {
    const completions = Object.values(task.completions || {}).filter(c => c && c.at);
    if (!completions.length) return startStr;
    const latest = completions.reduce((a, b) => (new Date(a.at) > new Date(b.at) ? a : b));
    return addIntervalToDateStr(toDateStr(new Date(latest.at)), task.repeat);
  }
  return occurrenceStartsOnDate(startStr, task.repeat, today) ? today : null;
}

/** FCM tokens for one account's devices, or for every device when uid is null. */
async function fcmTokensFor(db, uid) {
  const ref = db.collection('fcm-tokens');
  const snap = uid ? await ref.where('uid', '==', uid).get() : await ref.get();
  return snap.docs.map(d => d.data().token).filter(Boolean);
}

/** Sends a data-only push to each token and deletes the ones FCM says are dead. */
async function sendPushToTokens(db, tokens, data) {
  const messaging = admin.messaging();
  const results = await Promise.allSettled(tokens.map(token => messaging.send({ token, data })));
  const stale = [];
  results.forEach((result, i) => {
    const code = result.status === 'rejected' ? (result.reason?.errorInfo?.code ?? '') : '';
    if (code.includes('registration-token-not-registered') || code.includes('invalid-argument')) {
      stale.push(tokens[i]);
    }
  });
  await Promise.all(stale.map(token => db.collection('fcm-tokens').doc(token).delete()));
  return results.filter(r => r.status === 'fulfilled').length;
}

/**
 * Every few minutes, finds today's tasks (and events, which alert at their time regardless of completion) with a push alert time that has passed and that aren't
 * complete (or snoozed), and pushes the task's title — to just its owner when the task is private,
 * otherwise to every device. Each occurrence is alerted once (pushAlertsSent on the task).
 */
exports.taskPushAlerts = onSchedule(
  { schedule: 'every 5 minutes', timeZone: TIME_ZONE },
  async () => {
    const db = admin.firestore();
    const now = new Date();
    const today = toDateStr(now);
    const nowTime = now.toLocaleTimeString('en-GB', { timeZone: TIME_ZONE, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

    // Tasks and events both carry pushAlertTime (an event's kind may be unset), so query by it.
    const snap = await db.collection('calendarEvents').where('pushAlertTime', '>', '').get();
    for (const doc of snap.docs) {
      const task = doc.data();
      const isTask = task.kind === 'task';
      if (!task.pushAlertTime || nowTime < task.pushAlertTime) continue;

      const startStr = task.start?.dateTime ? toDateStr(new Date(task.start.dateTime)) : task.start?.date;
      if (!startStr) continue;
      // The occurrence's key is the date it's due; only alert on that day.
      // An event alerts on each day it starts (a multi-day one only on its first day).
      const dueDate = isTask
        ? taskDueDate(task, startStr, today)
        : (task.repeat ? (occurrenceStartsOnDate(startStr, task.repeat, today) ? today : null) : startStr);
      if (dueDate !== today) continue;

      if (isTask && task.completions?.[today]) continue;
      if (isTask && task.snoozes?.[today] && new Date(task.snoozes[today]) > now) continue;
      if (task.pushAlertsSent?.[today]) continue;

      let uid = null;
      if (task.isPrivate) {
        uid = task.createdByUid || null;
        if (!uid && task.memberId) {
          const links = await db.collection('memberLinks').where('memberId', '==', task.memberId).limit(1).get();
          uid = links.empty ? null : links.docs[0].id;
        }
        if (!uid) {
          console.warn(`taskPushAlerts: private task ${doc.id} has no owner to alert — skipping.`);
          continue;
        }
      }

      // No devices yet isn't "sent" — leave it unmarked so the next run tries again.
      const tokens = await fcmTokensFor(db, uid);
      if (!tokens.length) {
        console.log(`taskPushAlerts: no devices registered for task ${doc.id}.`);
        continue;
      }

      // Claim this occurrence before sending, so an overlapping run can't alert twice, and drop
      // markers older than two weeks so a daily repeat doesn't grow the map forever.
      const update = { [`pushAlertsSent.${today}`]: now.toISOString() };
      Object.keys(task.pushAlertsSent || {}).forEach(date => {
        if (daysBetweenDateStrs(date, today) > 14) update[`pushAlertsSent.${date}`] = admin.firestore.FieldValue.delete();
      });
      await doc.ref.update(update);

      const title = task.summary || (isTask ? 'A task' : 'Event');
      // The in-app twin of this push: tapping the push opens the app, which shows this as a banner
      // linking to (and highlighting) the item. Written before sending so it's there by the time
      // anyone taps. 'family' stands in for "everyone" because rules can only filter on a value.
      await db.collection('notifications').add({
        title,
        itemId: doc.id,
        itemKind: isTask ? 'task' : 'event',
        date: today,
        targetUid: uid || 'family',
        dismissedBy: [],
        createdAt: now.toISOString()
      });

      const sent = await sendPushToTokens(db, tokens, { title, body: '' });
      console.log(`taskPushAlerts: task ${doc.id} alerted ${sent}/${tokens.length} device(s).`);
    }

    // In-app notifications only matter for a couple of days; drop older ones.
    const cutoff = new Date(now.getTime() - 3 * 24 * 60 * 60 * 1000).toISOString();
    const stale = await db.collection('notifications').where('createdAt', '<', cutoff).get();
    await Promise.all(stale.docs.map(d => d.ref.delete()));
  }
);

/**
 * When someone saves a calendar item shared with the family, tells everyone else right away: a push
 * to their devices, and the in-app twin that shows as a banner next time they open the app. The
 * creator is excluded (their own devices, and the banner is pre-dismissed for them).
 */
exports.sharedItemAdded = onDocumentCreated(
  { document: 'calendarEvents/{itemId}', region: 'us-central1' },
  async event => {
    const item = event.data?.data();
    const alert = composeSharedItemAlert(item);
    if (!alert) return;
    const db = admin.firestore();

    await db.collection('notifications').add({
      title: alert.title,
      body: alert.body,
      itemId: event.params.itemId,
      itemKind: alert.itemKind,
      date: alert.date,
      targetUid: 'family',
      dismissedBy: [alert.creatorUid],
      createdAt: new Date().toISOString()
    });

    const snap = await db.collection('fcm-tokens').get();
    const tokens = snap.docs.filter(d => d.data().uid !== alert.creatorUid).map(d => d.data().token).filter(Boolean);
    if (!tokens.length) return;
    const sent = await sendPushToTokens(db, tokens, { title: alert.title, body: alert.body });
    console.log(`sharedItemAdded: ${event.params.itemId} alerted ${sent}/${tokens.length} device(s).`);
  }
);

/**
 * Every morning, pushes each unfinished task whose hard deadline is today or tomorrow — to just its
 * owner when private, otherwise to every device. Each deadline alerts once per day (hardDeadlineAlertsSent).
 */
exports.hardDeadlineAlerts = onSchedule(
  { schedule: 'every day 08:00', timeZone: TIME_ZONE },
  async () => {
    const db = admin.firestore();
    const now = new Date();
    const today = toDateStr(now);
    const tomorrow = toDateStr(new Date(now.getTime() + 24 * 60 * 60 * 1000));

    const snap = await db.collection('calendarEvents').where('hardDeadline', 'in', [today, tomorrow]).get();
    for (const doc of snap.docs) {
      const task = doc.data();
      if (task.kind !== 'task' || task.repeat) continue;
      if (Object.keys(task.completions || {}).length) continue;
      if (task.hardDeadlineAlertsSent?.[today]) continue;

      let uid = null;
      if (task.isPrivate) {
        uid = task.createdByUid || null;
        if (!uid && task.memberId) {
          const links = await db.collection('memberLinks').where('memberId', '==', task.memberId).limit(1).get();
          uid = links.empty ? null : links.docs[0].id;
        }
        if (!uid) {
          console.warn(`hardDeadlineAlerts: private task ${doc.id} has no owner to alert — skipping.`);
          continue;
        }
      }
      const tokens = await fcmTokensFor(db, uid);
      if (!tokens.length) continue;

      // Claim today's alert before sending, so an overlapping run can't send it twice.
      await doc.ref.update({ [`hardDeadlineAlertsSent.${today}`]: now.toISOString() });

      const title = `${task.summary || 'A task'} — due ${task.hardDeadline === today ? 'today' : 'tomorrow'}`;
      await db.collection('notifications').add({
        title,
        itemId: doc.id,
        itemKind: 'task',
        date: today,
        targetUid: uid || 'family',
        dismissedBy: [],
        createdAt: now.toISOString()
      });
      const sent = await sendPushToTokens(db, tokens, { title, body: 'Hard deadline' });
      console.log(`hardDeadlineAlerts: task ${doc.id} alerted ${sent}/${tokens.length} device(s).`);
    }
  }
);

/** On-demand regeneration for the dashboard widget's "Refresh" button. */
exports.regenerateBriefing = onCall(
  { secrets: ['CLAUDE_API_KEY', 'OPEN_WEATHER_API_KEY'], invoker: 'public' },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError('unauthenticated', 'Sign-in required');
    }

    const dateStr = (request.data && request.data.date) || toDateStr(new Date());
    try {
      const briefing = await buildBriefing(dateStr, claudeApiKey.value(), openWeatherApiKey.value());
      return { success: true, briefing };
    } catch (err) {
      console.error('regenerateBriefing error:', err);
      throw new HttpsError('internal', err.message || 'Failed to generate briefing');
    }
  }
);

/**
 * Regenerates a single AI-suggested facet of an already-generated briefing
 * (clothing, breakfast, lunch, or dinner) without recomputing weather/schedule/
 * calendar — cheap, fast, and lets the dashboard offer a per-card "different idea" refresh.
 */
exports.regenerateBriefingFacet = onCall(
  { secrets: ['CLAUDE_API_KEY', 'OPEN_WEATHER_API_KEY'], invoker: 'public' },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError('unauthenticated', 'Sign-in required');
    }

    const { date, facet } = request.data || {};
    if (!date || !facet) {
      throw new HttpsError('invalid-argument', 'date and facet are required');
    }

    const db = admin.firestore();
    const docRef = db.collection('remi-daily-briefing').doc(date);
    const snap = await docRef.get();
    if (!snap.exists) {
      throw new HttpsError('not-found', 'No briefing exists for this date yet');
    }
    const briefing = snap.data();
    const token = claudeApiKey.value();

    let updates;
    try {
      switch (facet) {
        case 'clothing': {
          if (!briefing.weather) {
            throw new HttpsError('failed-precondition', 'No weather data available for this day');
          }
          // The stored snapshot is from whenever the briefing was built (7:30 AM for
          // the scheduled run), so today's outfit advice re-reads the weather.
          let weather = briefing.weather;
          if (date === toDateStr(new Date())) {
            try {
              weather = await fetchWeatherSnapshot(openWeatherApiKey.value());
            } catch (err) {
              console.error('regenerateBriefingFacet weather refresh error:', err);
            }
          }
          const idea = await generateClothingIdea(token, weather, briefing.clothingIdea, {
            startTime: briefing.startTime,
            endTime: briefing.endTime,
            activities: briefing.activities,
            dayNote: noteWithFacts(briefing.dayNote, briefing.specialFacts)
          });
          await rejectAiSuggestion(db, briefing.clothingSuggestionId);
          const suggestionId = await logAiSuggestion(db, {
            featureType: 'remi-clothing',
            generatedContent: idea,
            contextSnapshot: { date, weather }
          });
          updates = { weather, clothingIdea: idea.reasoning, clothingSuggestionId: suggestionId };
          break;
        }
        case 'breakfast': {
          const idea = await generateBreakfastIdea(token, briefing.breakfastIdea, noteWithFacts(briefing.dayNote, briefing.specialFacts));
          await rejectAiSuggestion(db, briefing.breakfastSuggestionId);
          const suggestionId = await logAiSuggestion(db, {
            featureType: 'remi-breakfast',
            generatedContent: idea,
            contextSnapshot: { date }
          });
          updates = { breakfastIdea: idea.dish, breakfastSuggestionId: suggestionId };
          break;
        }
        case 'lunch': {
          if (briefing.lunchPlan !== 'pack') {
            throw new HttpsError('failed-precondition', 'Today is a hot-lunch day, not a packed lunch');
          }
          const idea = await generatePackedLunchIdea(token, briefing.packedLunchIdea, noteWithFacts(briefing.dayNote, briefing.specialFacts));
          await rejectAiSuggestion(db, briefing.packedLunchSuggestionId);
          const suggestionId = await logAiSuggestion(db, {
            featureType: 'remi-packed-lunch',
            generatedContent: idea,
            contextSnapshot: { date }
          });
          updates = { packedLunchIdea: idea.dish, packedLunchSuggestionId: suggestionId };
          break;
        }
        case 'dinner': {
          const idea = await generateDinnerIdea(token, briefing.dinnerIdea, noteWithFacts(briefing.dayNote, briefing.specialFacts));
          await rejectAiSuggestion(db, briefing.dinnerSuggestionId);
          const suggestionId = await logAiSuggestion(db, {
            featureType: 'remi-dinner',
            generatedContent: idea,
            contextSnapshot: { date }
          });
          updates = { dinnerIdea: idea.dish, dinnerSuggestionId: suggestionId };
          break;
        }
        default:
          throw new HttpsError('invalid-argument', `Unknown facet: ${facet}`);
      }
    } catch (err) {
      if (err instanceof HttpsError) throw err;
      console.error('regenerateBriefingFacet generation error:', err);
      throw new HttpsError('internal', err.message || 'Failed to regenerate');
    }

    updates.generatedAt = new Date().toISOString();
    await docRef.update(updates);
    return { success: true, ...updates };
  }
);

// ---------------------------------------------------------------------------
// Smart alerts
// ---------------------------------------------------------------------------

/**
 * Creates a smart alert unless a pending one from the same triggering rule already
 * exists — keeps an ongoing issue (e.g. registration that's been expired for weeks)
 * from generating a fresh alert every single night.
 */
async function upsertSmartAlert(db, { alertType, message, triggeringRule, expiresOn }) {
  const existing = await db.collection('smartAlerts')
    .where('triggeringRule', '==', triggeringRule)
    .where('status', '==', 'pending')
    .limit(1)
    .get();
  if (!existing.empty) return;

  await db.collection('smartAlerts').add({
    alertType,
    message,
    triggeringRule,
    ...(expiresOn ? { expiresOn } : {}),
    status: 'pending',
    createdAt: new Date().toISOString()
  });
}

/** Marks pending alerts about a day that has passed as expired, so they stop showing up as active. */
async function expireStaleSmartAlerts(db) {
  const today = toDateStr(new Date());
  const snap = await db.collection('smartAlerts').where('status', '==', 'pending').get();
  const stale = snap.docs.filter(d => !chatContext.alertIsCurrent(d.data(), today));
  await Promise.all(stale.map(d => d.ref.update({ status: 'expired' })));
  return stale.length;
}

/** A field trip on tomorrow's calendar, when tomorrow is otherwise a hot-lunch school day. */
async function evaluateFieldTripLunchAlert(db) {
  const tomorrow = new Date();
  tomorrow.setDate(tomorrow.getDate() + 1);
  const dateStr = toDateStr(tomorrow);

  const schedule = await resolveScheduleForDate(db, dateStr);
  if (schedule.schoolStatus !== 'school' || schedule.lunchPlan !== 'hot') return;

  const activities = await fetchActivitiesForDate(schedule.icalUrls, dateStr);
  const fieldTrip = activities.find(a => /field trip/i.test(a.title));
  if (!fieldTrip) return;

  await upsertSmartAlert(db, {
    alertType: 'field-trip-pack-lunch',
    message: `"${fieldTrip.title}" tomorrow — consider packing a lunch instead of hot lunch`,
    triggeringRule: `field-trip-lunch:${dateStr}`,
    expiresOn: dateStr
  });
}

async function evaluateSmartAlerts() {
  const db = admin.firestore();
  await expireStaleSmartAlerts(db);
  await evaluateFieldTripLunchAlert(db);
}

/** Runs every evening so alerts about tomorrow are ready by morning. */
exports.nightlySmartAlerts = onSchedule(
  { schedule: '0 20 * * *', timeZone: 'America/Chicago' },
  async () => {
    await evaluateSmartAlerts();
  }
);

/** Manual trigger for testing the same rules on demand, without waiting for the nightly run. */
exports.runSmartAlertsNow = onCall(
  { invoker: 'public' },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError('unauthenticated', 'Sign-in required');
    }
    try {
      await evaluateSmartAlerts();
      return { success: true };
    } catch (err) {
      console.error('runSmartAlertsNow error:', err);
      throw new HttpsError('internal', err.message || 'Failed to evaluate smart alerts');
    }
  }
);

// ---------------------------------------------------------------------------
// Vehicle maintenance alerts
// ---------------------------------------------------------------------------

/**
 * Finds vehicle services (and registrations) that have newly come due, writes one in-app
 * notification per item and sends a single push summarising them to every device, and keeps a
 * calendar task for each due item (see vehicle-tasks.js). What was already alerted is kept in
 * vehicleAlertState (Admin SDK only), so an ongoing issue isn't re-announced every morning.
 */
async function evaluateVehicleMaintenanceAlerts(db, now = new Date()) {
  const [vehiclesSnap, recordsSnap, readingsSnap, stateSnap] = await Promise.all([
    db.collection('vehicles').get(),
    db.collection('maintenanceRecords').get(),
    db.collection('odometerReadings').get(),
    db.collection('vehicleAlertState').get()
  ]);
  const state = {};
  stateSnap.docs.forEach(d => { state[d.data().stateId] = d.data(); });

  const vehicles = vehiclesSnap.docs.map(d => ({ id: d.id, ...d.data() }));
  const records = recordsSnap.docs.map(d => ({ id: d.id, ...d.data() }));
  const readings = readingsSnap.docs.map(d => ({ id: d.id, ...d.data() }));

  // Tasks first and in their own guard, so a problem there can't stop the alerts going out.
  try {
    const tasks = await vehicleTasks.syncVehicleTasks(db, { vehicles, records, readings, now, toDateStr });
    console.log(`vehicleMaintenanceAlerts: tasks ${tasks.created} created, ${tasks.completed} completed, ${tasks.removed} removed.`);
  } catch (err) {
    console.error('vehicleMaintenanceAlerts task sync error:', err);
  }

  const planned = vehicleMaintenance.planVehicleAlerts({ vehicles, records, readings, state, now });
  if (!planned.length) return { alerted: 0 };

  const today = toDateStr(now);
  for (const p of planned) {
    // Marked first, so a retry after a partial failure can't announce the same item twice.
    await db.collection('vehicleAlertState').doc(p.stateId.replace(/:/g, '_')).set({
      stateId: p.stateId, cycleKey: p.cycleKey, level: p.level, alertedAt: now.toISOString()
    });
    await db.collection('notifications').add({
      title: p.title,
      body: p.body,
      itemId: p.vehicleId,
      itemKind: 'vehicle',
      ...(p.action ? { action: p.action } : {}),
      date: today,
      targetUid: 'family',
      dismissedBy: [],
      createdAt: now.toISOString()
    });
  }

  const tokens = await fcmTokensFor(db, null);
  if (tokens.length) {
    const sent = await sendPushToTokens(db, tokens, vehicleMaintenance.summarizePush(planned));
    console.log(`vehicleMaintenanceAlerts: ${planned.length} item(s), pushed to ${sent}/${tokens.length} device(s).`);
  } else {
    console.log(`vehicleMaintenanceAlerts: ${planned.length} item(s), no devices registered.`);
  }
  return { alerted: planned.length };
}

/** Every morning, so a push about the car lands when someone can act on it. */
exports.vehicleMaintenanceAlerts = onSchedule(
  { schedule: '0 8 * * *', timeZone: TIME_ZONE },
  async () => {
    await evaluateVehicleMaintenanceAlerts(admin.firestore());
  }
);

/** Manual trigger for the same rules, to test without waiting for 8am. */
exports.runVehicleAlertsNow = onCall(
  { invoker: 'public' },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError('unauthenticated', 'Sign-in required');
    }
    try {
      return { success: true, ...(await evaluateVehicleMaintenanceAlerts(admin.firestore())) };
    } catch (err) {
      console.error('runVehicleAlertsNow error:', err);
      throw new HttpsError('internal', err.message || 'Failed to evaluate vehicle alerts');
    }
  }
);

// ---------------------------------------------------------------------------
// Google Calendar: per-person server-held refresh token
//
// The browser only ever holds a short-lived access token. Renewing it used to need a
// Google popup (which steals window focus); the refresh token lives here instead, keyed
// by the caller's Firebase uid in /googleCalendarTokens/{uid} (Admin-SDK only — the
// Firestore rules deny all client access), so a renewal is just a function call.
// ---------------------------------------------------------------------------

const googleOAuthClientSecret = defineSecret('GOOGLE_OAUTH_CLIENT_SECRET');
const GOOGLE_OAUTH_CLIENT_ID = '457123034868-glfqgt2t2thpbpqcgsqfs0s4k22qobop.apps.googleusercontent.com';
const GOOGLE_TOKEN_COLLECTION = 'googleCalendarTokens';

async function googleTokenRequest(params) {
  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: GOOGLE_OAUTH_CLIENT_ID,
      client_secret: googleOAuthClientSecret.value(),
      ...params
    })
  });
  const body = await response.json().catch(() => ({}));
  return { ok: response.ok, body };
}

async function googleRevoke(token) {
  await fetch('https://oauth2.googleapis.com/revoke', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token })
  }).catch(() => {});
}

/** Exchanges the one-time auth code from the browser's Connect click for tokens and stores the refresh token. */
exports.googleCalendarConnect = onCall(
  { secrets: ['GOOGLE_OAUTH_CLIENT_SECRET'] },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError('unauthenticated', 'Sign-in required');
    }
    const code = request.data?.code;
    if (typeof code !== 'string' || !code) {
      throw new HttpsError('invalid-argument', 'Missing authorization code');
    }

    // 'postmessage' is the redirect_uri Google's popup code client uses.
    const { ok, body } = await googleTokenRequest({ code, grant_type: 'authorization_code', redirect_uri: 'postmessage' });
    if (!ok) {
      console.error('googleCalendarConnect exchange failed:', JSON.stringify(body));
      throw new HttpsError('invalid-argument', body.error_description || 'Google rejected the authorization code');
    }

    const docRef = admin.firestore().collection(GOOGLE_TOKEN_COLLECTION).doc(request.auth.uid);
    if (!body.refresh_token) {
      // Google only issues a refresh token the first time an account grants access. Revoking
      // the grant forces the next Connect click to show consent again and return one.
      await googleRevoke(body.access_token);
      await docRef.delete().catch(() => {});
      throw new HttpsError('failed-precondition', 'no-refresh-token');
    }

    await docRef.set({
      refreshToken: body.refresh_token,
      scope: body.scope || null,
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    });
    return { accessToken: body.access_token, expiresIn: body.expires_in, scope: body.scope };
  }
);

/** Mints a fresh access token from the caller's stored refresh token — no popup involved. */
exports.googleCalendarToken = onCall(
  { secrets: ['GOOGLE_OAUTH_CLIENT_SECRET'] },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError('unauthenticated', 'Sign-in required');
    }
    const docRef = admin.firestore().collection(GOOGLE_TOKEN_COLLECTION).doc(request.auth.uid);
    const snap = await docRef.get();
    if (!snap.exists) {
      throw new HttpsError('failed-precondition', 'not-connected');
    }

    const { ok, body } = await googleTokenRequest({ refresh_token: snap.data().refreshToken, grant_type: 'refresh_token' });
    if (!ok) {
      console.error('googleCalendarToken refresh failed:', JSON.stringify(body));
      if (body.error === 'invalid_grant') {
        // Revoked or expired on Google's side — the person has to reconnect.
        await docRef.delete().catch(() => {});
        throw new HttpsError('failed-precondition', 'not-connected');
      }
      throw new HttpsError('internal', body.error_description || 'Token refresh failed');
    }
    return { accessToken: body.access_token, expiresIn: body.expires_in, scope: body.scope };
  }
);

/** Forgets the caller's Google connection and revokes the grant at Google. */
exports.googleCalendarDisconnect = onCall(async (request) => {
  if (!request.auth) {
    throw new HttpsError('unauthenticated', 'Sign-in required');
  }
  const docRef = admin.firestore().collection(GOOGLE_TOKEN_COLLECTION).doc(request.auth.uid);
  const snap = await docRef.get();
  if (snap.exists) {
    await googleRevoke(snap.data().refreshToken);
    await docRef.delete();
  }
  return { success: true };
});

// ---------------------------------------------------------------------------
// Drive time: how long to get from the family's home to an event, with traffic
//
// Uses the Google Routes API (Compute Routes), which takes plain address text for both ends, so
// no separate geocoding step is needed. The browser never sees the API key.
// ---------------------------------------------------------------------------

const googleMapsApiKey = defineSecret('GOOGLE_MAPS_API_KEY');

/** One driving-time lookup, in seconds, for a given departure time. Throws HttpsError on failure. */
async function routesDriveSeconds(origin, destination, departAt) {
  // The API rejects a departure time in the past, so nudge it just ahead of now.
  const depart = new Date(Math.max(departAt.getTime(), Date.now() + 60 * 1000));
  const response = await fetch('https://routes.googleapis.com/directions/v2:computeRoutes', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Goog-Api-Key': googleMapsApiKey.value(),
      'X-Goog-FieldMask': 'routes.duration,routes.distanceMeters'
    },
    body: JSON.stringify({
      origin: typeof origin === 'string' ? { address: origin } : origin,
      destination: typeof destination === 'string' ? { address: destination } : destination,
      travelMode: 'DRIVE',
      routingPreference: 'TRAFFIC_AWARE',
      departureTime: depart.toISOString()
    })
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    console.error('driveTime routes request failed:', response.status, JSON.stringify(body));
    if (response.status === 400 || response.status === 404) {
      throw new HttpsError('not-found', 'Couldn\'t find a driving route to that location');
    }
    throw new HttpsError('internal', 'The routing service didn\'t respond — try again');
  }
  const route = body.routes && body.routes[0];
  if (!route) {
    throw new HttpsError('not-found', 'Couldn\'t find a driving route to that location');
  }
  return { seconds: parseInt(String(route.duration).replace('s', ''), 10), meters: route.distanceMeters || 0 };
}

/**
 * When to leave home to arrive at an event right as it starts. Traffic depends on when you
 * actually set out, so this looks up the drive for a first guess at the departure, then once more
 * at the departure that guess implies, and uses the second answer.
 */
exports.driveTime = onCall(
  { secrets: ['GOOGLE_MAPS_API_KEY'] },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError('unauthenticated', 'Sign-in required');
    }
    const { origin, destination, arriveAtIso } = request.data || {};
    const arriveAt = new Date(arriveAtIso);
    if (typeof origin !== 'string' || !origin.trim() || origin.length > 300 ||
        typeof destination !== 'string' || !destination.trim() || destination.length > 300 ||
        isNaN(arriveAt.getTime())) {
      throw new HttpsError('invalid-argument', 'A home address, a location and an arrival time are required');
    }

    const guess = await routesDriveSeconds(origin, destination, new Date(arriveAt.getTime() - 30 * 60 * 1000));
    const refined = await routesDriveSeconds(origin, destination, new Date(arriveAt.getTime() - guess.seconds * 1000));
    return {
      minutes: Math.ceil(refined.seconds / 60),
      leaveByIso: new Date(arriveAt.getTime() - refined.seconds * 1000).toISOString(),
      distanceMeters: refined.meters
    };
  }
);

// ---------------------------------------------------------------------------
// Place suggestions: address autocomplete for an event's location
//
// Uses the Google Places API (New) Autocomplete endpoint with the same server-side key as drive
// time, so the browser never holds a Maps key. The event stores the chosen text as-is, which is
// exactly what driveTime takes as a destination.
// ---------------------------------------------------------------------------

exports.placeSuggestions = onCall(
  { secrets: ['GOOGLE_MAPS_API_KEY'] },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError('unauthenticated', 'Sign-in required');
    }
    const { input, sessionToken } = request.data || {};
    if (typeof input !== 'string' || !input.trim() || input.length > 200) {
      throw new HttpsError('invalid-argument', 'Type part of an address or place name');
    }

    const response = await fetch('https://places.googleapis.com/v1/places:autocomplete', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': googleMapsApiKey.value()
      },
      body: JSON.stringify({
        input: input.trim(),
        ...(typeof sessionToken === 'string' && sessionToken.length <= 100 ? { sessionToken } : {})
      })
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      console.error('placeSuggestions request failed:', response.status, JSON.stringify(body));
      throw new HttpsError('internal', 'Address suggestions are unavailable right now');
    }
    const suggestions = (body.suggestions || [])
      .map(s => s.placePrediction)
      .filter(Boolean)
      .slice(0, 5)
      .map(p => ({
        text: p.text?.text || '',
        main: p.structuredFormat?.mainText?.text || p.text?.text || '',
        secondary: p.structuredFormat?.secondaryText?.text || ''
      }))
      .filter(s => s.text);
    return { suggestions };
  }
);

// ---------------------------------------------------------------------------
// Nearby restaurants: find a chain or cuisine near home, with hours and drive time
//
// Uses Places API (New) Text Search with the home address as plain text ("Pizza Hut near <address>"),
// so no geocoding is needed. Results carry the place_id, which is the only Places value meant to be
// stored long term; hours and open-now are looked up again through placeStatus when wanted.
// ---------------------------------------------------------------------------

/** Today's hours line from a Places opening-hours object, in the place's own local time. */
function todaysHours(hours) {
  const lines = hours?.weekdayDescriptions;
  if (!Array.isArray(lines) || lines.length !== 7) return '';
  // Matched by weekday name, in the family's time zone (the places searched are near home).
  const weekday = new Date().toLocaleDateString('en-US', { weekday: 'long', timeZone: TIME_ZONE });
  const line = lines.find(l => l.startsWith(weekday)) || '';
  return line.replace(/^[A-Za-z]+:\s*/, '');
}

function summarizePlace(p) {
  const hours = p.currentOpeningHours || p.regularOpeningHours;
  return {
    placeId: p.id,
    name: p.displayName?.text || '',
    address: p.formattedAddress || '',
    cuisineLabel: p.primaryTypeDisplayName?.text || '',
    phone: p.nationalPhoneNumber || '',
    website: p.websiteUri || '',
    mapsUrl: p.googleMapsUri || '',
    openNow: typeof p.currentOpeningHours?.openNow === 'boolean' ? p.currentOpeningHours.openNow : null,
    hoursToday: todaysHours(hours),
    dineIn: typeof p.dineIn === 'boolean' ? p.dineIn : null,
    takeout: typeof p.takeout === 'boolean' ? p.takeout : null,
    delivery: typeof p.delivery === 'boolean' ? p.delivery : null,
    business: p.businessStatus || ''
  };
}

const PLACE_FIELDS = [
  'id', 'displayName', 'formattedAddress', 'location', 'primaryTypeDisplayName', 'nationalPhoneNumber',
  'websiteUri', 'googleMapsUri', 'currentOpeningHours', 'regularOpeningHours', 'dineIn', 'takeout',
  'delivery', 'businessStatus'
];

exports.nearbyRestaurants = onCall(
  { secrets: ['GOOGLE_MAPS_API_KEY'] },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError('unauthenticated', 'Sign-in required');
    }
    const { query, origin } = request.data || {};
    if (typeof query !== 'string' || !query.trim() || query.length > 100 ||
        typeof origin !== 'string' || !origin.trim() || origin.length > 300) {
      throw new HttpsError('invalid-argument', 'A restaurant or food type and a home address are required');
    }

    const response = await fetch('https://places.googleapis.com/v1/places:searchText', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': googleMapsApiKey.value(),
        'X-Goog-FieldMask': PLACE_FIELDS.map(f => `places.${f}`).join(',')
      },
      body: JSON.stringify({
        textQuery: `${query.trim()} near ${origin.trim()}`,
        includedType: 'restaurant',
        strictTypeFiltering: false,
        pageSize: 5,
        rankPreference: 'RELEVANCE'
      })
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      console.error('nearbyRestaurants request failed:', response.status, JSON.stringify(body));
      throw new HttpsError('internal', 'Restaurant search is unavailable right now');
    }

    const places = (body.places || []).filter(p => p.id && p.businessStatus !== 'CLOSED_PERMANENTLY').slice(0, 5);
    const results = await Promise.all(places.map(async (p) => {
      const summary = summarizePlace(p);
      const latLng = p.location ? { latitude: p.location.latitude, longitude: p.location.longitude } : null;
      try {
        const drive = await routesDriveSeconds(origin.trim(), latLng ? { location: { latLng } } : p.formattedAddress, new Date());
        return { ...summary, driveMinutes: Math.ceil(drive.seconds / 60), distanceMeters: drive.meters };
      } catch (err) {
        // A missing drive time shouldn't hide the restaurant.
        return { ...summary, driveMinutes: null, distanceMeters: null };
      }
    }));
    results.sort((a, b) => (a.driveMinutes ?? Infinity) - (b.driveMinutes ?? Infinity));
    return { results };
  }
);

/** Fresh open-now and today's hours for saved restaurants, by place_id (at most 20 per call). */
exports.placeStatus = onCall(
  { secrets: ['GOOGLE_MAPS_API_KEY'] },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError('unauthenticated', 'Sign-in required');
    }
    const ids = request.data?.placeIds;
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > 20 ||
        !ids.every(id => typeof id === 'string' && /^[\w-]{1,200}$/.test(id))) {
      throw new HttpsError('invalid-argument', 'Between 1 and 20 place ids are required');
    }

    const statuses = await Promise.all(ids.map(async (id) => {
      const response = await fetch(`https://places.googleapis.com/v1/places/${encodeURIComponent(id)}`, {
        headers: {
          'X-Goog-Api-Key': googleMapsApiKey.value(),
          'X-Goog-FieldMask': 'id,currentOpeningHours,regularOpeningHours,businessStatus'
        }
      });
      if (!response.ok) {
        console.warn('placeStatus lookup failed:', id, response.status);
        return null;
      }
      const p = await response.json().catch(() => null);
      if (!p) return null;
      const s = summarizePlace(p);
      return { placeId: id, openNow: s.openNow, hoursToday: s.hoursToday, business: s.business };
    }));
    return { statuses: statuses.filter(Boolean) };
  }
);

// ---------------------------------------------------------------------------
// Schedule exceptions: turn a parent's free-text description of one day into fields
// ---------------------------------------------------------------------------

const HHMM_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Reads e.g. "Sept 25 Remi starts 30 minutes earlier (8:30am) and it's a school pride day,
 * wear green and blue" into the structured fields the schedule actually uses. Only a
 * suggestion — the client shows the result for the parent to confirm or correct before
 * saving, and the original text is kept as the day's note for the AI suggestion prompts.
 */
exports.parseScheduleException = onCall(
  { secrets: ['CLAUDE_API_KEY'], invoker: 'public' },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError('unauthenticated', 'Sign-in required');
    }

    const text = typeof request.data?.text === 'string' ? request.data.text.trim().slice(0, 1500) : '';
    if (!text) {
      throw new HttpsError('invalid-argument', 'Describe the day first');
    }
    const defaults = request.data?.defaults || {};
    const startTime = HHMM_PATTERN.test(defaults.startTime) ? defaults.startTime : '08:00';
    const endTime = HHMM_PATTERN.test(defaults.endTime) ? defaults.endTime : '14:30';
    const lunchPlan = defaults.lunchPlan === 'pack' ? 'packed' : 'hot';

    const now = new Date();
    const today = toDateStr(now);
    const weekday = now.toLocaleDateString('en-US', { weekday: 'long', timeZone: TIME_ZONE });

    const prompt =
      `You turn a parent's free-text note about one particular school day into structured fields. Today is ` +
      `${weekday}, ${today}.\n\nThe regular schedule: school runs ${formatTime12h(startTime)} to ` +
      `${formatTime12h(endTime)}, and lunch is normally ${lunchPlan}.\n\nThe note: "${text}"\n\n` +
      `Respond with ONLY a JSON object of this exact shape, no other text:\n` +
      `{\n` +
      `  "date": "YYYY-MM-DD" or null,\n` +
      `  "title": "a label of at most 5 words, e.g. 'School pride day'",\n` +
      `  "noSchool": true or false,\n` +
      `  "startTime": "HH:mm" (24-hour) or null,\n` +
      `  "endTime": "HH:mm" (24-hour) or null,\n` +
      `  "lunchPlan": "hot" or "pack" or null\n` +
      `}\n\n` +
      `Rules:\n` +
      `- "date" only if the note names or clearly implies a specific day; when no year is given use the next ` +
      `upcoming occurrence on or after today. Otherwise null.\n` +
      `- "startTime"/"endTime" only when that time differs from the regular schedule. Resolve relative wording ` +
      `("30 minutes earlier", "an hour late", "gets out at 1") against the regular times above. An explicit ` +
      `clock time in the note always wins over your arithmetic. Otherwise null.\n` +
      `- "lunchPlan" only if the note says to pack a lunch ("pack") or that hot lunch is happening ("hot"); ` +
      `otherwise null.\n` +
      `- Things that aren't schedule facts (what to wear, what to bring, themes, reminders) do NOT go in any ` +
      `field — they stay in the note itself, which is kept as written.`;

    try {
      const parsed = extractJson(await callClaude(claudeApiKey.value(), prompt, 400));
      return {
        date: DATE_PATTERN.test(parsed.date) ? parsed.date : null,
        title: typeof parsed.title === 'string' ? parsed.title.trim().slice(0, 60) : '',
        noSchool: parsed.noSchool === true,
        startTime: HHMM_PATTERN.test(parsed.startTime) ? parsed.startTime : null,
        endTime: HHMM_PATTERN.test(parsed.endTime) ? parsed.endTime : null,
        lunchPlan: parsed.lunchPlan === 'hot' || parsed.lunchPlan === 'pack' ? parsed.lunchPlan : null
      };
    } catch (err) {
      console.error('parseScheduleException error:', err);
      throw new HttpsError('internal', err.message || 'Could not read that description');
    }
  }
);

// ---------------------------------------------------------------------------
// Reference library: flyers, guides and notes the family chat can answer from
//
// Each entry is a text snapshot in /referenceDocs/{id} — pasted directly, or fetched from a
// public link (web page, PDF, or a link-shared Google Doc). Written only here (Admin SDK);
// the client reads and deletes them.
// ---------------------------------------------------------------------------

const REFERENCE_COLLECTION = 'referenceDocs';
/** Per-document cap on stored text. These are flyers, not manuals. */
const MAX_REFERENCE_CHARS = 30000;
/** How much reference text goes into a single chat prompt. */
const CHAT_REFERENCE_BUDGET = 24000;
const MAX_FETCH_BYTES = 8 * 1024 * 1024;
const MAX_REDIRECTS = 5;

function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return (
      a === 0 || a === 10 || a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168)
    );
  }
  const lower = ip.toLowerCase();
  const mapped = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return isPrivateIp(mapped[1]);
  return lower === '::1' || lower === '::' || lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('fe80');
}

/** Refuses anything that isn't a plain public http(s) address, so a saved link can't be pointed at internal services. */
async function assertPublicUrl(rawUrl) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new HttpsError('invalid-argument', "That doesn't look like a valid link");
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new HttpsError('invalid-argument', 'Only http(s) links are supported');
  }
  const addresses = net.isIP(url.hostname)
    ? [{ address: url.hostname }]
    : await dns.lookup(url.hostname, { all: true }).catch(() => []);
  if (addresses.length === 0 || addresses.some(a => isPrivateIp(a.address))) {
    throw new HttpsError('invalid-argument', "Couldn't reach that link");
  }
  return url;
}

/** Google Doc share/edit links become their plain-text export; anything else is used as given. */
function normalizeDocumentUrl(url) {
  const match = url.pathname.match(/^\/document\/(?:u\/\d+\/)?d\/([\w-]+)/);
  if (url.hostname === 'docs.google.com' && match) {
    return new URL(`https://docs.google.com/document/d/${match[1]}/export?format=txt`);
  }
  return url;
}

/** Fetches a public URL, following redirects by hand so every hop is re-checked, with a time and size limit. */
async function fetchPublicUrl(rawUrl) {
  let url = normalizeDocumentUrl(await assertPublicUrl(rawUrl));
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const res = await fetch(url, {
      redirect: 'manual',
      signal: AbortSignal.timeout(15000),
      headers: { 'User-Agent': 'FamilyCommandCenter/1.0', Accept: 'text/html,application/pdf,text/plain,*/*;q=0.5' }
    }).catch(() => { throw new HttpsError('invalid-argument', "Couldn't reach that link"); });

    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      url = await assertPublicUrl(new URL(res.headers.get('location'), url).toString());
      continue;
    }
    // A private Google Doc bounces to the sign-in page rather than returning an error.
    if (url.hostname === 'accounts.google.com' || res.status === 401 || res.status === 403) {
      throw new HttpsError('failed-precondition', 'That link needs a login. Share it so anyone with the link can view it, or paste the text instead.');
    }
    if (!res.ok) {
      throw new HttpsError('invalid-argument', `That link returned an error (${res.status})`);
    }
    if (Number(res.headers.get('content-length')) > MAX_FETCH_BYTES) {
      throw new HttpsError('invalid-argument', 'That file is too large');
    }
    const buffer = Buffer.from(await res.arrayBuffer());
    if (buffer.length > MAX_FETCH_BYTES) {
      throw new HttpsError('invalid-argument', 'That file is too large');
    }
    return { buffer, contentType: (res.headers.get('content-type') || '').toLowerCase(), finalUrl: url.toString() };
  }
  throw new HttpsError('invalid-argument', 'That link redirected too many times');
}

/** Reduces a fetched response to { title, text }. Handles HTML pages, PDFs and plain text. */
async function extractDocumentText({ buffer, contentType, finalUrl }) {
  const isPdf = contentType.includes('application/pdf') || buffer.subarray(0, 5).toString() === '%PDF-';
  if (isPdf) {
    const parser = new PDFParse({ data: buffer });
    try {
      const { text } = await parser.getText();
      return { title: '', text };
    } finally {
      await parser.destroy();
    }
  }
  if (contentType.includes('text/plain') || finalUrl.includes('format=txt')) {
    return { title: '', text: buffer.toString('utf8') };
  }
  if (contentType.includes('html') || contentType === '') {
    const $ = cheerio.load(buffer.toString('utf8'));
    const title = ($('meta[property="og:title"]').attr('content') || $('title').first().text() || '').trim();
    $('script, style, noscript, svg, nav, footer, header, form, iframe').remove();
    // Newlines after block-level elements keep paragraphs and list items from running together.
    $('br').replaceWith('\n');
    $('p, div, li, h1, h2, h3, h4, h5, h6, tr, section, article').each((_, el) => { $(el).append('\n'); });
    const root = $('main').length ? $('main') : $('article').length ? $('article') : $('body');
    return { title, text: root.text() };
  }
  throw new HttpsError('invalid-argument', "That kind of file isn't supported yet. Use a web page, PDF, or Google Doc, or paste the text.");
}

function cleanDocumentText(text) {
  return text
    .replace(/\r/g, '')
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** A one-or-two sentence summary (and a title when none was given) so the chat can tell what a document covers. */
async function summarizeReferenceDoc(token, text, givenTitle) {
  try {
    const raw = await callClaude(
      token,
      `Here is a document a family saved for reference (it may be a flyer, guide, or notes).\n\n` +
      `${text.slice(0, 8000)}\n\n` +
      `Respond with ONLY a JSON object of the exact shape {"title": "...", "summary": "..."} — no other ` +
      `text. "title" is a short descriptive title of at most 8 words${givenTitle ? ` (use "${givenTitle}")` : ''}. ` +
      `"summary" is one or two plain sentences saying what the document covers and what questions it could ` +
      `answer.`,
      300
    );
    const parsed = extractJson(raw);
    return {
      title: givenTitle || String(parsed.title || '').trim().slice(0, 100),
      summary: String(parsed.summary || '').trim().slice(0, 400)
    };
  } catch (err) {
    console.error('summarizeReferenceDoc error:', err);
    return { title: givenTitle || '', summary: '' };
  }
}

/** Builds the stored fields for a reference doc from either pasted text or a public link. */
async function buildReferenceDocFields(token, { title, text, url }) {
  let source;
  let body;
  let pageTitle = '';
  if (url) {
    const fetched = await fetchPublicUrl(url);
    const extracted = await extractDocumentText(fetched);
    body = extracted.text;
    pageTitle = extracted.title;
    source = { source: 'url', url: fetched.finalUrl.includes('/export?format=txt') ? url : fetched.finalUrl };
  } else {
    body = text;
    source = { source: 'paste', url: null };
  }

  body = cleanDocumentText(body || '');
  if (body.length < 20) {
    throw new HttpsError('invalid-argument', "Couldn't find any readable text there");
  }
  const truncated = body.length > MAX_REFERENCE_CHARS;
  if (truncated) body = body.slice(0, MAX_REFERENCE_CHARS);

  const givenTitle = (title || '').trim().slice(0, 100);
  const generated = await summarizeReferenceDoc(token, body, givenTitle || pageTitle.slice(0, 100));
  return {
    ...source,
    title: generated.title || givenTitle || pageTitle.slice(0, 100) || 'Untitled document',
    summary: generated.summary || body.slice(0, 160),
    text: body,
    truncated,
    fetchedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };
}

/** Adds a reference doc from pasted text or a public link. */
exports.addReferenceDoc = onCall(
  { secrets: ['CLAUDE_API_KEY'], invoker: 'public', timeoutSeconds: 90 },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError('unauthenticated', 'Sign-in required');
    }
    const { title, text, url } = request.data || {};
    if (!url && (typeof text !== 'string' || !text.trim())) {
      throw new HttpsError('invalid-argument', 'Paste some text or add a link');
    }

    const fields = await buildReferenceDocFields(claudeApiKey.value(), {
      title: typeof title === 'string' ? title : '',
      text: typeof text === 'string' ? text : '',
      url: typeof url === 'string' && url.trim() ? url.trim() : ''
    });
    const ref = await admin.firestore().collection(REFERENCE_COLLECTION).add({
      ...fields,
      createdAt: new Date().toISOString(),
      createdBy: request.auth.uid
    });
    return { id: ref.id };
  }
);

/** Re-fetches a linked reference doc so its saved snapshot catches up with the page. */
exports.refreshReferenceDoc = onCall(
  { secrets: ['CLAUDE_API_KEY'], invoker: 'public', timeoutSeconds: 90 },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError('unauthenticated', 'Sign-in required');
    }
    const id = request.data?.id;
    const docRef = admin.firestore().collection(REFERENCE_COLLECTION).doc(String(id || ''));
    const snap = id ? await docRef.get() : null;
    if (!snap?.exists) {
      throw new HttpsError('not-found', 'That document no longer exists');
    }
    const existing = snap.data();
    if (existing.source !== 'url' || !existing.url) {
      throw new HttpsError('failed-precondition', 'Only linked documents can be refreshed');
    }
    // Keeps the current title (which may have been given by hand); the summary is regenerated.
    const fields = await buildReferenceDocFields(claudeApiKey.value(), { title: existing.title, url: existing.url });
    await docRef.update(fields);
    return { success: true };
  }
);

// Uploaded files (PDFs, photos, plain text) live in Cloud Storage under documents/{uid}/ and each gets a
// /referenceDocs entry like a pasted or linked one, so the chat can answer from them too.
const REFERENCE_FILE_MAX_BYTES = 15 * 1024 * 1024;
const REFERENCE_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];

/**
 * The text of an uploaded file. A PDF's own text layer is used when it has one; a photo, or a scanned PDF with
 * no text layer, is read by Claude instead.
 */
async function extractUploadedFileText(token, buffer, contentType) {
  if (contentType === 'text/plain') return buffer.toString('utf8');
  const isPdf = contentType === 'application/pdf';
  if (isPdf) {
    const parser = new PDFParse({ data: buffer });
    try {
      const { text } = await parser.getText();
      if (cleanDocumentText(text || '').length >= 40) return text;
    } catch (err) {
      console.error('extractUploadedFileText pdf text error:', err);
    } finally {
      await parser.destroy();
    }
  }
  const data = buffer.toString('base64');
  const block = isPdf
    ? { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data } }
    : { type: 'image', source: { type: 'base64', media_type: contentType, data } };
  return callClaude(token, [
    block,
    {
      type: 'text',
      text: `Transcribe all of the readable text in this ${isPdf ? 'document' : 'image'}, keeping its order and ` +
        `line structure, including names, dates, amounts, phone numbers and addresses. If there is little or no ` +
        `text, describe in a few plain sentences what it shows instead. Respond with only the text.`
    }
  ], 4000);
}

/** Turns an uploaded Storage file into a /referenceDocs entry. The caller may only use files in their own folder. */
exports.addReferenceFile = onCall(
  { secrets: ['CLAUDE_API_KEY'], invoker: 'public', timeoutSeconds: 120, memory: '512MiB' },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError('unauthenticated', 'Sign-in required');
    }
    const { path, title } = request.data || {};
    if (typeof path !== 'string' || !path.startsWith(`documents/${request.auth.uid}/`) || path.includes('..')) {
      throw new HttpsError('invalid-argument', 'Upload the file first');
    }
    const file = admin.storage().bucket().file(path);
    const [exists] = await file.exists();
    if (!exists) {
      throw new HttpsError('not-found', "That upload didn't arrive. Try again");
    }

    try {
      const [meta] = await file.getMetadata();
      const contentType = String(meta.contentType || '').toLowerCase();
      if (Number(meta.size) > REFERENCE_FILE_MAX_BYTES) {
        throw new HttpsError('invalid-argument', 'That file is too large (15 MB at most)');
      }
      if (contentType !== 'application/pdf' && contentType !== 'text/plain' && !REFERENCE_IMAGE_TYPES.includes(contentType)) {
        throw new HttpsError('invalid-argument', 'Upload a PDF, a photo (JPEG, PNG, WebP) or a text file');
      }
      const [buffer] = await file.download();
      const fileName = String(meta.metadata?.originalName || path.split('/').pop()).slice(0, 200);

      let body;
      try {
        body = cleanDocumentText(await extractUploadedFileText(claudeApiKey.value(), buffer, contentType));
      } catch (err) {
        console.error('addReferenceFile extract error:', err);
        throw new HttpsError('internal', "Couldn't read that file. Try a clearer copy");
      }
      if (!body) {
        throw new HttpsError('invalid-argument', "Couldn't find anything readable in that file");
      }
      const truncated = body.length > MAX_REFERENCE_CHARS;
      if (truncated) body = body.slice(0, MAX_REFERENCE_CHARS);

      const givenTitle = (typeof title === 'string' ? title : '').trim().slice(0, 100);
      const fallbackTitle = fileName.replace(/\.[^.]+$/, '').slice(0, 100);
      const generated = await summarizeReferenceDoc(claudeApiKey.value(), body, givenTitle);
      const now = new Date().toISOString();
      const ref = await admin.firestore().collection(REFERENCE_COLLECTION).add({
        source: 'file',
        url: null,
        title: generated.title || givenTitle || fallbackTitle || 'Untitled document',
        summary: generated.summary || body.slice(0, 160),
        text: body,
        truncated,
        storagePath: path,
        fileName,
        contentType,
        size: Number(meta.size) || buffer.length,
        fetchedAt: now,
        updatedAt: now,
        createdAt: now,
        createdBy: request.auth.uid
      });
      return { id: ref.id };
    } catch (err) {
      // A file that can't become a document shouldn't be left behind in Storage.
      await file.delete({ ignoreNotFound: true }).catch(() => {});
      throw err;
    }
  }
);

/**
 * Picks the reference docs to include in a family-chat prompt. A handful of short flyers
 * all fit, so they go in whole; only once the library outgrows the prompt budget does a
 * quick Claude call choose the ones that look relevant to the question.
 */
async function selectReferenceDocs(db, message) {
  const snap = await db.collection(REFERENCE_COLLECTION).get();
  const docs = snap.docs
    .map(d => ({ id: d.id, ...d.data() }))
    .filter(d => d.text)
    .sort((a, b) => (a.title || '').localeCompare(b.title || ''));
  if (docs.length === 0) return [];

  let chosen = docs;
  if (docs.reduce((sum, d) => sum + d.text.length, 0) > CHAT_REFERENCE_BUDGET) {
    try {
      const index = docs.map((d, i) => `${i + 1}. ${d.title}: ${d.summary || ''}`).join('\n');
      const raw = await callClaude(
        claudeApiKey.value(),
        `A family saved these reference documents:\n${index}\n\nTheir question: "${message || ''}"\n\n` +
        `Respond with ONLY a JSON object of the exact shape {"numbers": [1, 2]} listing the numbers of at ` +
        `most 3 documents likely to help answer it, or an empty list if none would.`,
        100
      );
      const numbers = extractJson(raw).numbers;
      chosen = (Array.isArray(numbers) ? numbers : [])
        .map(n => docs[Number(n) - 1])
        .filter(Boolean)
        .slice(0, 3);
    } catch (err) {
      console.error('selectReferenceDocs routing error:', err);
      chosen = docs;
    }
  }

  let remaining = CHAT_REFERENCE_BUDGET;
  const selected = [];
  for (const d of chosen) {
    if (remaining <= 0) break;
    const text = d.text.slice(0, remaining);
    remaining -= text.length;
    selected.push({ id: d.id, title: d.title || 'Untitled document', text });
  }
  return selected;
}
