"use strict";
// Form filling: form_input and form_fill (the work happens in forms.content.js).
(function () {
  const FILES = ["features/forms.content.js", "features/keys.content.js"]; // keys: for code editors and date segments
  registerMethods({
    form_input: (p) => page(p, "forms_set", FILES),
    form_fill: (p) => page(p, "forms_fill", FILES),
  });
})();
