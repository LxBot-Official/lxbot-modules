"""Extract public fields from one bounded arxiv.org abstract page, without executing HTML."""
import json
import sys
from html.parser import HTMLParser


def clean(text):
    return ' '.join(text.split())


class Paper(HTMLParser):
    def __init__(self):
        super().__init__()
        self.meta = {}
        self.credits = []
        self.authors = []
        self.subject = []
        self.in_authors = self.in_subject = False
        self.author = None

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        classes = (attrs.get('class') or '').split()
        if tag == 'meta':
            key = attrs.get('name') or attrs.get('property') or ''
            value = clean(attrs.get('content') or '')
            if key == 'citation_author':
                self.credits.append(value)
            elif key.startswith(('citation_', 'og:')):
                self.meta.setdefault(key, value)
        elif tag == 'span' and 'primary-subject' in classes:
            self.in_subject = True
        elif tag == 'div' and 'authors' in classes:
            self.in_authors = True
        elif tag == 'a' and self.in_authors:
            self.author = []

    def handle_data(self, data):
        if self.in_subject:
            self.subject.append(data)
        if self.author is not None:
            self.author.append(data)

    def handle_endtag(self, tag):
        if tag == 'span':
            self.in_subject = False
        elif tag == 'div':
            self.in_authors = False
        elif tag == 'a' and self.author is not None:
            self.authors.append(clean(''.join(self.author)))
            self.author = None

    def record(self):
        # Visible names preserve the author's preferred order; citation_author may be surname-first.
        names = list(filter(None, self.authors or self.credits))
        meta = self.meta.get
        return dict(
            id=meta('citation_arxiv_id'), url=meta('og:url'),
            title=(meta('citation_title') or meta('og:title') or '')[:512],
            authors=[name[:128] for name in names[:8]], total=len(names),
            submitted=meta('citation_date'), revised=meta('citation_online_date'),
            category=clean(''.join(self.subject))[:150],
            abstract=(meta('citation_abstract') or meta('og:description') or '')[:8192],
        )


if __name__ == '__main__':
    paper = Paper()
    paper.feed(sys.stdin.buffer.read().decode('utf-8'))
    paper.close()
    print(json.dumps(paper.record(), ensure_ascii=False))
