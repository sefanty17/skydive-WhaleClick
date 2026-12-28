"""Observe only a leading quoted say; never interpret or dispatch actions."""
from __future__ import annotations


class SayPreview:
    """One stream, one leading say, at most one complete snapshot per chunk.

    Once any other command/content or the closing quote arrives, observation
    ends. In particular a say after a click must wait for native execution.
    """

    def __init__(self):
        self.state = "leading"
        self.verb = ""
        self.quote = None
        self.body = []
        self.last = ""

    def feed(self, content):
        if not isinstance(content, str) or self.state == "done":
            return None
        for char in content:
            if self.state == "leading":
                if char.isspace():
                    continue
                self.state = "verb"
            if self.state == "verb":
                if char in " \t" and self.verb == "say":
                    self.state = "quote"
                else:
                    self.verb += char.lower()
                    if not "say".startswith(self.verb):
                        self.state = "done"
                        break
            elif self.state == "quote":
                if char in " \t":
                    continue
                if char not in ('"', "'"):
                    self.state = "done"
                    break
                self.quote = char
                self.state = "body"
            elif self.state == "body":
                if char == self.quote or char in "\r\n":
                    self.state = "done"
                    break
                if char == "\\":
                    self.state = "escape"
                else:
                    self.body.append(char)
            elif self.state == "escape":
                if char in "\r\n":
                    self.state = "done"
                    break
                self.body.append({"n": "\n", "t": "\t", '"': '"', "'": "'", "\\": "\\"}.get(char, "\\" + char))
                self.state = "body"
        text = "".join(self.body).strip()
        if text and text != self.last:
            self.last = text
            return text
        return None
