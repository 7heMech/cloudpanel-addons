# Interface design

How pages should look and read, so a new one matches the rest. Each rule comes
from a decision in review; what no review settled is not a rule. The shared
parts and their code are in [Shared interface](platform.md#shared-interface).

## Text

- One line per setting. What only some people need goes behind a "?" beside the
  title; what nobody needs goes.
- No line repeats what the title, a field or a button already says.
- Name a state for what it is, such as Creating, not Running.
- A line's own words are the link, such as "waiting for health check" opening
  the log, without an extra word beside them. The link is underlined and keeps
  the colour of its text.

## States

- A normal state is plain grey text, in a list and after a card's title, where a
  dot stands between them. A badge is for what needs a look or is in progress.
- Colour is for the badge. The text beside it stays grey, unless it says
  something failed and the badge does not.
- Certificates in the Sites list all have a badge; only the ones to look at have
  a colour.

## Lists and buttons

- Rows and tiles have no visible checkboxes. A click picks one, shown by a
  slight background without a border, and one button acts on everything picked.
  In a table that can be long, Select all and Clear stand beside the count once
  one is picked. The checkbox stays for the keyboard and screen readers.
- A click anywhere on a row that opens something opens it.
- Copy is an icon inside the block it copies, in the middle of a block of one
  line. Another action on that value is an icon beside it, below it on a phone.
- A sign-in or 2FA form has one shape: the main button and "Use a passkey" equal
  on one line under the fields, without icons. Without a passkey the main button
  takes the line. Cancel is plain text beside the title.
- A 2FA code is six boxes with no label or hint. An error stands below the
  buttons, so nothing moves.

## Layout

- The header, the title and the content stand at the same place on every page,
  and a scrollbar moves nothing.
- On a phone, text, icons and buttons keep room around them: no title at the
  very edge, nothing touching the line above.

## Before a pull request

Look at each changed page on a computer and a phone, in dark and light, and in
its rarer states. Show before and after in dark, and one light image at the end.
