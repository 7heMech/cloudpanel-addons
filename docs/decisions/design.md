# Interface design

How pages should look and read, so a new one matches the rest. Each rule comes
from a decision in review; what no review settled is not a rule. The shared
parts and their code are in [Shared interface](platform.md#shared-interface).

## Text

- One line per setting: its name, and at the right its state and its control. What
  turning it on changes goes behind a "?" beside the name; what nobody needs goes.
- A note about a field goes behind a "?" beside its label, not under the field.
  What a choice does can be in the choice's own words.
- What is wrong, and what to do about it, is always in view, never only behind a
  "?". So is what can hurt whoever flips the switch, unless it passes by itself,
  such as a block that ends after an hour.
- Too much text is slop. Never explain the obvious: no line says what a title,
  a field, a button or the page already shows, or what a button will do, and a
  page has no description under its title. A line stays only if someone would
  choose wrong or get stuck without it, such as what stops working. When in
  doubt, cut it.
- A result the page already shows gets no toast; `announce` reads it out. It gets
  one when a filter hides the row it changed.
- Name a state for what it is, such as Creating, not Running.
- A line's own words are the link, such as "waiting for health check" opening
  the log, without an extra word beside them. The link is underlined and keeps
  the colour of its text.

## States

- A normal state is plain grey text, in a list and after a card's title, where a
  dot stands between them. Colour is for what needs a look or is in progress.
- A state is coloured text without a box. The text beside it stays grey, unless
  it says something failed and the state does not.
- In a table a long reason stands behind a "?" after the state, so the row stays one
  line.
- A setting's state is itself the link to its details, such as "Valid until
  2029-01-30" opening the certificate.
- Two things keep a tag: the certificates in the Sites list, where only the ones
  to look at have a colour, and New, Updated and Recommended beside an
  addon's name.

## Lists and buttons

- Rows and tiles have no visible checkboxes. A click picks one, shown by a
  slight background without a border, and one button acts on everything picked.
  The checkbox stays for the keyboard and screen readers.
- In a table of sites, picking starts with Select in the head. The count,
  Select all, Cancel and what acts on the picked rows then take the head's place,
  or the bottom of the screen on a phone.
- A table of sites is one line per site under small grey headings: the name bold,
  the rest grey, and colour only for what needs a look. Its search takes the
  title's place and is as wide as the column of sites.
- Buttons that act on picked rows, and their count, show only while a row is
  picked. On a computer they keep their room, so nothing moves.
- A row has one button at most, for the main thing done there. Its other actions
  are grey text after it, in a column that ends where the table does; one that
  destroys something is red. Select all is text too. Inside a line of text an
  action is underlined, as a link is.
- A list has a low head: its title, and its actions as text at the right. What new
  sites get is chosen there, as "New sites" and a picker without a box.
- A row whose window holds all that can be done is one line, two or three on a
  phone, that ends in an arrow and has no button. Deleting is in the window, at
  the left.
- A setting that belongs to the one above it is indented and is not bold. Several
  have separating lines, which start where their names do. One alone has none: it
  stands closer and hangs on a thin line from the setting above.
- A setting's switch is level with its name, also with more words below the name.
  How often it runs is chosen right before the switch, not in a row of its own.
- On a phone a setting's control stays beside its name and its state goes below.
- A setting that is a long text has Edit beside its switch, which opens the text in
  a window. Pictures stay on the page, under their setting, to be compared.
- A card of steps or of things to start has one left edge: its title, its rows and
  what a row opens start there, with no mark, number or line before them. At the
  right of a row stands what was found and one sign: a check for done, an arrow for
  what opens, an arrow up for what waits on another row. What is left to do is bold.
  A card of steps that is minimized says after its title how far it is, on a phone
  below it. Open, its steps say so.
- A click anywhere on a row that opens something opens it.
- Copy is an icon inside the block it copies, in the middle of a block of one
  line. Another action on that value is an icon beside it, below it on a phone.
- A new random value is the rotate icon inside the field, at its right.
- A field that is already saved shows Save only once it differs. A button never
  says just Change.
- A link names only the place it opens, not the way there.
- A sign-in or 2FA form has one shape: the main button and "Use a passkey" equal
  on one line under the fields, without icons. Without a passkey the main button
  takes the line. Cancel is plain text beside the title.
- A 2FA code is six boxes with no label or hint. An error stands below the
  buttons, so nothing moves.

## Popups

- The title, and beside it Cancel or Close as plain text; no ruled header or
  footer, and nothing at the bottom that only closes.
- One width for what is read or answered, with its button as wide as the popup;
  forms of several columns, tables and long reviews are wider, with their buttons
  at the right on a computer. A third button, such as Delete, stands at the left.
- A popup is held at the top of the window, so a line that appears makes it grow
  downwards. A long one scrolls between its title and its buttons.
- An error or a status stands below the button it answers, so it moves no field
  or button unless the popup already fills the window. It goes when the form is
  sent again.
- A form opens with its first field focused, or the link that leads on. A
  yes or no and a review open with Cancel focused, or the field for a typed word.
- A dangerous button is outlined in red, and filled where a typed word unlocks
  it, which is typed beside it.
- A warning is only an amber tint, an error a red one and news a grey one, on a page
  as in a popup: plain text and no border. A warning's heading is amber.
- A yes or no says in one line what the title does not: what stops, what is lost
  and what stays. A review names in lists what changes, and in a sentence only
  what the lists do not say.

## Layout

- The page's title, tabs and cards start where the logo does, 20px from the edge
  on a phone, with the same room at the right.
- A title stands level with the middle of its button, which is the size of any
  other. Checking again is not the page's main action: it is a link beside when
  the page was last checked.
- The header, the title and the content stand at the same place on every page,
  and a scrollbar moves nothing.
- On a phone an addon's sections are a line of two or three, and from four up a
  dropdown under the title that names the open one. They never stand in a row that
  scrolls: nobody sees that it does.
- On a phone, text, icons and buttons keep room around them: no title at the
  very edge, nothing touching the line above.

## Before a pull request

Look at each changed page on a computer and a phone, in dark and light, and in
its rarer states. Show before and after in dark, and one light image at the end.
