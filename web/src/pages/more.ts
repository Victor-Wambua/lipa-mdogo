import { pageHead } from '../lib/components.ts';
import { h } from '../lib/dom.ts';
import type { RenderResult } from '../lib/router.ts';
import { allowed } from '../lib/session.ts';
import { S } from '../strings.ts';

const M = S.more;

export function morePage(): RenderResult {
  const link = (href: string, label: string, note: string) =>
    h('li', null, h('a', { href }, label), h('p', { class: 'muted' }, note));
  return {
    title: M.title,
    node: h(
      'div',
      { class: 'stack-l' },
      pageHead(M.title, M.lead),
      h(
        'ul',
        { class: 'link-list' },
        link('#/reminders', S.reminders.title, 'Messages that would be sent. Never sent.'),
        allowed('setup.manage')
          ? link('#/setup', S.setup.title, 'Shop, items, plans and customers.')
          : null,
        allowed('audit.view')
          ? link('#/records', S.records.title, 'Audit log, books check, day jobs.')
          : null,
      ),
      h(
        'section',
        { class: 'stack-s', 'aria-labelledby': 'about-h' },
        h('h2', { id: 'about-h' }, M.about),
        h('p', null, M.aboutLead),
      ),
      h(
        'section',
        { class: 'stack-s', 'aria-labelledby': 'links-h' },
        h('h2', { id: 'links-h' }, M.links),
        h(
          'ul',
          null,
          h(
            'li',
            null,
            h('a', { href: 'https://github.com/Victor-Wambua/lipa-mdogo' }, 'Source code'),
          ),
          h(
            'li',
            null,
            h(
              'a',
              { href: 'https://github.com/Victor-Wambua/lipa-mdogo/blob/main/docs/CASE-STUDY.md' },
              'Case study',
            ),
          ),
          h(
            'li',
            null,
            h(
              'a',
              { href: 'https://github.com/Victor-Wambua/lipa-mdogo/blob/main/docs/DECISIONS.md' },
              'Design decisions',
            ),
          ),
        ),
      ),
    ),
  };
}
