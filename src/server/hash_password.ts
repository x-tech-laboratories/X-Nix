// `npm run hash-password [file]`: writes the install's one owner's password to the accounts file given (password.hash by
// default), which X_NIX_PASSWORD_HASH_FILE then names; `<name> <file>` also names the owner for single sign-on. Through
// X-App's hash-password command, which asks at a terminal or reads stdin so the password never lands in argv or history.

import { hash_password_command } from "@x-tech-laboratories/x-app/server/hash_password";

await hash_password_command("X_NIX_PASSWORD_HASH_FILE");
