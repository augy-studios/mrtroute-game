// What is liquid glass here: the header, the dialogs and the chat. The
// cards are content, so they stay plain.

import { startGlass } from "./glass-page.js";

startGlass({
  lens: [".topbar", ".modal", ".chat-fab", ".chat-panel"],
});
