export default function register({ tool, z }) {
  const tabId = z.number().int().optional().describe('Tab id from firefox_list_tabs. Defaults to the active tab.');
  const ref = z.string().optional().describe('Element ref (e.g. "e12") from firefox_snapshot.');
  const selector = z.string().optional().describe('CSS selector (use if no ref).');
  const value = z.union([z.string(), z.number(), z.boolean(), z.array(z.string())])
    .describe('true/false for checkbox or switch; option value or label for radio and select (list for multi-select); text otherwise. Dates: YYYY-MM-DD, time HH:MM, color #rrggbb.');

  tool('form_input',
    'Set one form control (checkbox, radio, select, text, number, range, date, color, contenteditable) and get its new state. Use instead of firefox_click/firefox_type when you know the value you want.',
    { tabId, ref, selector, value });

  tool('form_fill',
    'Fill several form controls in order, optionally submitting the form. Stops at the first failure. Use for forms with more than one field.',
    {
      tabId,
      fields: z.array(z.object({ ref, selector, value })).min(1).max(100),
      submit: z.boolean().optional().describe('Submit the form afterwards; invalid fields are reported instead.'),
    });
}
