# Forms

## Tools
- `firefox_form_input {tabId?, ref?|selector?, value}`: set one control (checkbox, ARIA checkbox/switch/radio, radio, select, multi-select, text-like, textarea, number, range, date/time/month/week/datetime-local, color, contenteditable) and return its new state.
- `firefox_form_fill {tabId?, fields:[{ref?|selector?, value}], submit?}`: set several in order; stops at the first failure and names the fields already done. `submit` reports invalid fields, otherwise calls `form.requestSubmit()` on the form of the last field that is in one.

Extension methods: `form_input`, `form_fill` (content commands `forms_set`, `forms_fill`).

## Limits
- Top document only: no iframes or shadow DOM for `selector`/`ref` lookup.
- Custom widgets without native inputs or `role=checkbox|switch|radio|radiogroup` (custom dropdowns, date pickers) need `firefox_click`.
- Events are synthetic (`isTrusted=false`).
- A revert is detected only if it happens within about 60 ms of the change.
- After `submit`, the result says the form was submitted, not that the server accepted it. A submit handler that calls `preventDefault()` also counts as submitted.
- File inputs are refused (use `firefox_upload_file`).

## Security
- Password values are never returned or put in error messages.
- Page text (labels, options, validation messages) appears in results and errors as data only.
- Nothing runs on a page until one of these tools is called.

## Testing
`server/test/forms.test.js` (unit) and `test-e2e/features/forms.mjs` (headless, ports 47913/8773). The "controlled input" in the fixture imitates React's value tracker; real React and Vue have not been tested.
