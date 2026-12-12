// ==UserScript==
// @name         Annoying Websites
// @namespace    http://tampermonkey.net/
// @version      6.9
// @license      Unlicense
// @description  Block Harmful Websites
// @author       Jim Chen
// @downloadURL  https://raw.githubusercontent.com/jimchen2/llm.jimchen.me/master/public/annoying-website.user.js
// @match        *://*.huaren.us/*
// @match        *://*.zombsroyale.io/*
// @run-at       document-start
// @grant        none
// ==/UserScript==

(function () {
  "use strict";

  blockSite();

  function blockSite() {
    window.location.replace("https://github.com/jimchen2/randompapers");
    alert(
      "WEBSITE BLOCKED\n\nSite blocked by Userscript because it contains extremist contents.\n\nPlease go for a walk."
    );
  }
})();
