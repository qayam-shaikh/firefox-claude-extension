"use strict";
// firefox_upload_file: the server reads the files; the content script hands them to the page.
(function () {
  registerMethods({
    upload_file: (params) => page(params, "upload_file", ["features/upload.content.js"]),
  });
})();
