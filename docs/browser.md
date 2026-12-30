# Browser app

[Back to README](../README.md) · [User guide](usage.md)

[term.gloom.sh](https://term.gloom.sh) runs Gloom in a browser tab, with no install and no account to start. Your layouts, watchlists and settings stay in that browser, and sync to your other devices once you sign in.

On a phone, the panes stack at full width. The arrow in the title bar lists them.

Some first visits open with **Start here**, three things to try on the company you came for. It goes once they are done, or when you close it.

## Accounts

Most functions open signed out, with limits. Chat, teams and sync need a free account. [Plans](open-source.md#plans) shows what Plus and Pro add.

Sign in with an email and password, or with **Google** or **GitHub**.

- An account made with Google or GitHub has no password. In the desktop app and the terminal, choose **Sign in with the browser instead**.
- If your email already has a password, use it. Google and GitHub are refused for it: you come back to the Log in form, where you can also reset the password. You can connect Google or GitHub from your account page afterwards.

## Links

| Link | Opens |
|---|---|
| `term.gloom.sh/?fn=ERN&arg=NVDA` | A function, as if you typed `ERN NVDA` |
| `term.gloom.sh/?ticker=NVDA&tab=news` | A company, on one tab |
| A share link | A pane as the sender saw it, with its drawings and zoom |

A link that carries text for Ask Gloom, Theses or Chat shows the command first and waits for you to press **Run**.

Anyone can open a share link. To make one, you need a verified account. A pane with Gloom Cloud data asks the reader to sign in.

On a Mac or Windows computer, **Open in Desktop App** in the command bar continues with the same ticker in the desktop app. It shows when you are signed in.

## Compared with the desktop app

| | Browser | Desktop |
|---|---|---|
| Charts, news, filings, screeners, alerts | Yes | Yes |
| Plugins | A built-in set, such as Polls and Prediction Markets | Any |
| Brokers | No | Yes |
| TV, Substack, custom RSS feeds | No | Yes |
| Notes as files, AI on your own computer | No | Yes |
| Panes in windows of their own | No | Yes |

The browser app [does not install plugins](../PLUGINS.md#where-plugins-run).

To run it on your own machine, see [Contributing](../CONTRIBUTING.md#release-and-browser-development).
