/** The playbook behind newsletter_guide: how to write, check and hand over an email in Orgo's editor. */

export const NEWSLETTER_GUIDE = `# Writing a newsletter in Orgo

The person expects an email that reads like the organisation talking, looks right on a phone and asks for one thing. You compose it as a design: sections (rows) of blocks, drawn by Orgo into HTML every inbox can show. Never write the HTML of the email yourself.

## The loop

1. **Read.** newsletter_overview: earlier emails, templates, saved sections, who you may send as and to. Read one or two recent emails with newsletter_read and keep their voice, colours, font and footer.
2. **Know the point.** Who gets it, and the one thing they should do. Use only facts the person or their data gave you; never invent a date, price, quote or link. Ask when one is missing.
3. **Compose** from the blocks below. Ask newsletter_guide with blocks: [the types you will use] for their fields first.
4. **Save** with newsletter_save. It answers with warnings (values the email ignored) and issues (what inboxes and spam filters hold against it). Fix both and save again.
5. **Show.** You cannot see the email. newsletter_send_test puts it in the person's own inbox; or they open it in Orgo. Say that you have not seen it.
6. **Send** only when the person asks: newsletter_send without confirm says who gets it and how many. Show them that, and confirm only after their yes.

## The design

\`\`\`json
{"format": "orgo-1",
 "settings": {"preheader": "Three dates for your diary", "linkColor": "#0f766e", "fontFamily": "georgia"},
 "rows": [
  {"layout": "1", "columns": [{"blocks": [
    {"type": "heading", "props": {"text": "Spring at Riverside", "level": 1}},
    {"type": "text", "props": {"html": "<p>Dear {firstName},</p><p>The garden opens on 4 May.</p>"}},
    {"type": "button", "props": {"label": "Register", "url": "https://example.org/register"}}]}]},
  {"layout": "1", "columns": [{"blocks": [{"type": "footer", "props": {"text": "Riverside Club, 1 River Street"}}]}]}]}
\`\`\`

- A row has a layout and exactly as many columns as it names: 1, 1-1, 1-2, 2-1, 1-3, 3-1, 1-1-1, 1-1-1-1 (the numbers are widths). A two-column row may set split (20 to 80), the left column's percent. Columns stack on phones unless stackOnMobile is false.
- A row may have a name (for the editor) and a style: background, backgroundImage, backgroundTo (a second colour to blend into), textColor, fontFamily, paddingTop, paddingBottom, paddingX. The fields and limits come with newsletter_guide blocks.
- Colours are #rrggbb. Links are https, mailto, tel or sms, or a link tag. Pictures are https and come from newsletter_add_photo.
- **Set the look once, in settings**, and leave the colours off the blocks: buttons take brandColor, dividers and callouts accentColor, headings headingFont. Start from the organisation's recent emails, or merge a theme below into settings and put their own colour in brandColor and linkColor. To change the look of an email that exists, change its settings and drop the block colours that repeated the old look; keep the ones chosen on purpose.
- To use a saved palette from newsletter_overview, copy its four colours into settings and leave brandColor and accentColor empty.
- To start from a template (Orgo shares ready-made ones, sharedByOrgo: monthly news, event invitation, fundraising appeal, membership renewal, survey and more), read it, replace every sample word, and save it as a new newsletter.
- Ids are given on the first save. When changing an email, send the whole design with the ids it had: live editing, history and poll answers go by them.

## Words for each reader

{firstName}, {lastName}, {fullName}, {userEmail}, {localCenterName}, {membershipLevelName}, {subscriptionEndDate}, {organizationName} become the reader's own, and work in the subject too. An empty value leaves nothing, so a sentence must read well without it. As the whole address of a link: {preferencesUrl}, {unsubscribeUrl}, {viewInBrowserUrl} (public newsletters), {userProfileURL}, and {eventRegisterUrl}, {eventAgendaUrl} in an email to an event's attendees.

## What good looks like

- Subject: the news itself, under 50 characters where it can be, no capitals or exclamation marks. Preheader: the next most useful thing, not the subject again.
- Open with the point. One level 1 heading. Short paragraphs, sentences under 25 words, words the reader uses.
- One main button, saying what happens ("Reserve a seat", not "Click here"). Several stories: a digest, one row each, picture 1-2 beside a level 3 heading, two lines and a link.
- More text than pictures, and nothing important only inside a picture. Every picture has alt.
- Two or three colours, at most a heading font and a text font, room between sections. Dark sections set background and textColor together.
- Sections that work: a logo header; a letter ("Dear {firstName},"); a band on the brand colour with one heading, a line and a button; picture beside text; three figures in 1-1-1; coming events; a quote; a donation appeal; a poll; thanks and a signature.
- Events and news change: use the event, events and news blocks rather than typing them, so the email shows them as they are on the day it is sent.
- End with a footer. The unsubscribe link comes with it.
- Under 100 KB, or Gmail cuts the email and the unsubscribe link off.

## Limits to respect

- An email made in the old editor (editor "old") cannot be changed here: the person edits it in Orgo, or you write a new one.
- A save names the expectedContentVersion it was read at. When someone changed the email since, it is refused: read again and put your change into theirs.
- Saving a scheduled newsletter changes what goes out; saving a public one changes its web page. The tools ask first.
`;

/** What the codes of the checks mean and what to do (api NewsletterDesignRenderer and DeliverabilityChecklist). */
export const ISSUES: Record<string, string> = {
  preheader_missing: 'Add a preheader (settings.preheader): the short line inboxes show after the subject.',
  alt_missing: 'A picture has no description for people who cannot see it (alt, or name on a logo).',
  link_missing: 'A button or link has no address yet.',
  link_dropped: 'A link was left out: its address is not one an email can open.',
  link_not_secure: 'A link starts with http://. Use https:// where the site supports it.',
  picture_dropped: 'A picture was left out: its address must start with https:// and have no spaces, quotes or brackets.',
  too_big: 'The email is over 100 KB. Gmail cuts it short and hides the unsubscribe link.',
  mostly_pictures: 'The email is mostly pictures. Spam filters prefer more text.',
  subject_too_long: 'The subject is longer than 80 characters, so inboxes cut it.',
  subject_all_caps: 'The subject is all in capitals, which spam filters dislike.',
  subject_exclamations: 'The subject has more than one exclamation mark.',
  link_text_mismatch: 'A link shows one web address but opens another.',
  sentence_too_long: 'A sentence is over 25 words. Shorter ones are easier to read.',
  nothing_to_click: 'There is nothing to click. Add a button or a link to what you want readers to do.',
  poll_incomplete: 'A poll needs a question and at least two answers.',
  event_missing: 'An event block shows nothing: the event does not exist, is not published, or this account may not see it.',
};
