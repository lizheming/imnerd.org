'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { JSDOM } = require('jsdom');
const ThinkViewEta = require('think-view-eta');

const theme = path.resolve(__dirname, '..');
const body = '<p>正文</p><div class="content">嵌套内容</div>';

async function render(type, allowComment = true) {
  const comments = [];
  const widgets = {
    Widget_Options: {
      row: {},
      themeConfig: {postCopyright: '版权说明'},
      navigation: [],
      title: () => '博客',
      keywords: () => '',
      description: () => '',
      themeUrl: file => file
    },
    Widget_Archive: {
      row: {id: 1, pathname: 'sample'},
      next: () => true,
      have: () => true,
      title: () => '标题',
      content: () => body,
      date: () => '2026-01-01',
      commentsNum: () => '暂无评论',
      allow: permission => permission === 'comment' && allowComment
    },
    Widget_Eureka_PostMarkdown: {row: {markdown: ''}}
  };
  const data = {
    widget: name => widgets[name],
    comment(options) {
      comments.push(options);
      return '<section id="comments"></section>';
    }
  };
  const file = path.join(theme, `${type}.eta`);
  const html = await new ThinkViewEta(file, data, {
    viewPath: theme,
    options: {varName: 'firekylin'}
  }).render();
  return {document: JSDOM.fragment(html), comments};
}

test('post annotations target only the article body, even with nested content classes', async () => {
  const {document, comments} = await render('post');
  assert.equal(comments.length, 1);
  assert.equal(comments[0].title, '');
  const roots = document.querySelectorAll(comments[0].annotationRoot);
  assert.equal(roots.length, 1);
  assert.equal(roots[0].innerHTML, body);
  assert.ok(document.querySelector('#comments'));
});

test('pages keep ordinary comments and closed posts skip the comment component', async () => {
  const page = await render('page');
  assert.equal(page.comments.length, 1);
  assert.equal(page.comments[0].annotationRoot, undefined);
  const closed = await render('post', false);
  assert.equal(closed.comments.length, 0);
});
