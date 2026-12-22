-- Aerial - Code outline sidebar (functions and methods) on the right
local gh = function(r)
  return 'https://github.com/' .. r
end

vim.pack.add {
  gh 'stevearc/aerial.nvim',
}

local function by_position(a, b)
  return a.lnum < b.lnum or (a.lnum == b.lnum and a.col < b.col)
end

-- Go: gopls gives the methods as top-level symbols `(*T).M`. Put each method
-- under its type `T` (when `T` is in the same file), with the name `M`.
local function group_go_methods(items)
  local types = {}
  for _, item in ipairs(items) do
    if item.kind == 'Struct' or item.kind == 'Class' then
      types[item.name] = item
    end
  end
  local function set_level(item, level)
    item.level = level
    for _, child in ipairs(item.children or {}) do
      set_level(child, level + 1)
    end
  end
  local top, changed = {}, {}
  for _, item in ipairs(items) do
    -- `(*T).M`, `(T).M`, `(*T[K]).M`
    local type_name, method = item.name:match '^%(%*?([%w_]+)[^)]*%)%.(.+)$'
    local parent = item.kind == 'Method' and types[type_name]
    if parent then
      item.name = method
      item.parent = parent
      set_level(item, parent.level + 1)
      parent.children = parent.children or {}
      table.insert(parent.children, item)
      changed[parent] = true
    else
      table.insert(top, item)
    end
  end
  for parent in pairs(changed) do
    table.sort(parent.children, by_position)
  end
  return top
end

require('aerial').setup {
  backends = { 'lsp', 'treesitter', 'markdown', 'man' },
  -- Show only types, functions, methods, constructors and interfaces
  filter_kind = { 'Struct', 'Class', 'Function', 'Method', 'Constructor', 'Interface' },
  -- Show the interface name, but not the methods of the interface
  post_parse_symbol = function(_, item)
    return not (item.parent and item.parent.kind == 'Interface')
  end,
  post_add_all_symbols = function(bufnr, items)
    if vim.bo[bufnr].filetype == 'go' then
      return group_go_methods(items)
    end
    return items
  end,
  -- One outline window that follows the current code buffer
  attach_mode = 'global',
  layout = {
    default_direction = 'right',
    -- Always at the far right, beside the code
    placement = 'edge',
    width = 35,
    min_width = 30,
    max_width = { 50, 0.25 },
    -- Same as the explorer: no winbar, no empty row at the top
    -- conceal: show the end of long names (see below)
    win_opts = { winbar = '', conceallevel = 2, concealcursor = 'nvic' },
  },
  -- Keep the window open for files with no symbols
  close_automatic_events = {},
  -- A cursor move in the outline scrolls the code to the symbol
  autojump = true,
  highlight_on_hover = true,
  close_on_select = false,
  show_guides = true,
  keymaps = {
    -- Back to the code, same as the explorer
    ['<esc>'] = {
      callback = function()
        vim.cmd.wincmd 'p'
      end,
      desc = 'Focus code',
    },
    -- Jump to the symbol and focus the code, same as <CR> (default: fold and unfold the tree)
    ['h'] = 'actions.jump',
    ['l'] = 'actions.jump',
  },
}

-- Long names: hide the start of the name instead of the end, so that
-- `(*MyServiceConfigurator).SetupConf` shows as `…igurator).SetupConf`.
-- A conceal extmark replaces the start of the name with `…`. The buffer text
-- does not change, thus the aerial rows and highlights stay correct.
local trunc_ns = vim.api.nvim_create_namespace 'aerial_truncate_left'

local function truncate_left(aer_bufnr)
  if not vim.api.nvim_buf_is_valid(aer_bufnr) then
    return
  end
  vim.api.nvim_buf_clear_namespace(aer_bufnr, trunc_ns, 0, -1)
  local winid = vim.fn.bufwinid(aer_bufnr)
  if winid == -1 then
    return
  end
  local bufnr = require('aerial.util').get_buffers(aer_bufnr)
  local data = require 'aerial.data'
  if not bufnr or not data.has_symbols(bufnr) then
    return
  end
  -- One empty cell at the right of the name, as padding
  local width = vim.api.nvim_win_get_width(winid) - vim.fn.getwininfo(winid)[1].textoff - 1
  local lines = vim.api.nvim_buf_get_lines(aer_bufnr, 0, -1, false)
  local row = 0
  -- Same order as the aerial render: one line for each visible symbol
  for _, item in data.get_or_create(bufnr):iter { skip_hidden = true } do
    local line = lines[row + 1]
    if not line then
      break
    end
    -- Cells to hide, plus one for the `…`
    local excess = vim.api.nvim_strwidth(line) - width + 1
    if excess > 1 then
      local name = require('aerial.util').remove_newlines(item.name)
      local name_start = #line - #name
      local chars = vim.fn.strchars(name)
      -- Hide whole characters until the hidden width is enough; keep the last character
      local n, hidden = 0, 0
      while hidden < excess and n < chars - 1 do
        hidden = hidden + vim.api.nvim_strwidth(vim.fn.strcharpart(name, n, 1))
        n = n + 1
      end
      if n > 0 then
        local end_col = name_start + #vim.fn.strcharpart(name, 0, n)
        vim.api.nvim_buf_set_extmark(aer_bufnr, trunc_ns, row, name_start, { end_col = end_col, conceal = '…' })
      end
    end
    row = row + 1
  end
end

local render = require 'aerial.render'
local update_aerial_buffer = render.update_aerial_buffer
render.update_aerial_buffer = function(buf)
  update_aerial_buffer(buf)
  local _, aer_bufnr = require('aerial.util').get_buffers(buf or 0)
  if aer_bufnr then
    truncate_left(aer_bufnr)
  end
end

-- The aerial position lookup (cursor in the code -> row in the outline) walks the
-- rows in tree order and stops at the first symbol after the cursor. With the Go
-- methods under their type, the tree order is not the source order. This version
-- does the same lookup in source order, and returns the row of the symbol.
local function compare(range, lnum, col)
  if range.lnum > lnum then
    return 1, false
  elseif range.lnum == lnum then
    if range.col > col then
      return 1, false
    elseif range.col == col then
      return 0, true
    end
  end
  return -1, range.end_lnum > lnum or (range.end_lnum == lnum and range.end_col >= col)
end

-- Symbols are refreshed 300ms after an edit. Until then, an outline row can
-- point past the end of a shortened buffer; skip the jump instead of erroring.
local navigation = require 'aerial.navigation'
local select_symbol = navigation.select_symbol
navigation.select_symbol = function(item, winid, bufnr, opts)
  local lnum = item.selection_range and item.selection_range.lnum or item.lnum
  local line_count = vim.api.nvim_buf_line_count(bufnr)
  if not lnum or lnum < 1 or lnum > line_count then
    return
  end
  return select_symbol(item, winid, bufnr, opts)
end

require('aerial.window').get_symbol_position = function(bufdata, lnum, col, include_hidden)
  local rows, items = {}, {}
  for _, item, row in bufdata:iter { skip_hidden = not include_hidden } do
    rows[item] = row
    table.insert(items, item)
  end
  table.sort(items, by_position)

  local relative = 'above'
  local symbol, prev, exact_symbol
  for _, item in ipairs(items) do
    local cmp, inside = compare(item, lnum, col)
    if inside then
      exact_symbol = item
      if item.selection_range then
        cmp = compare(item.selection_range, lnum, col)
      end
    end
    if cmp < 0 then
      relative = 'below'
    elseif cmp == 0 then
      relative = 'exact'
      symbol = item
      break
    else
      symbol = prev or item
      break
    end
    prev = item
  end
  symbol = symbol or prev
  return {
    lnum = symbol and rows[symbol] or 1,
    closest_symbol = symbol,
    exact_symbol = exact_symbol,
    relative = relative,
  }
end

vim.api.nvim_create_autocmd('WinResized', {
  desc = 'Truncate long aerial names on the left',
  callback = function()
    for _, winid in ipairs(vim.v.event.windows) do
      if vim.api.nvim_win_is_valid(winid) and vim.w[winid].is_aerial_win then
        truncate_left(vim.api.nvim_win_get_buf(winid))
      end
    end
  end,
})

-- Jump to the next / previous visible item in the aerial outline
local function jump_aerial(step)
  local data = require 'aerial.data'
  local util = require 'aerial.util'
  local bufnr = util.get_buffers()
  if not bufnr or not data.has_symbols(bufnr) then
    return
  end
  local bufdata = data.get_or_create(bufnr)
  local count = bufdata:count { skip_hidden = true }
  if count == 0 then
    return
  end
  local cur
  if util.is_aerial_buffer() then
    cur = vim.api.nvim_win_get_cursor(0)[1]
  else
    local pos = require('aerial.window').get_position_in_win(bufnr, vim.api.nvim_get_current_win())
    cur = pos and pos.lnum or 1
    if step > 0 and pos and pos.relative == 'above' then
      step = step - 1
    end
  end
  local target = cur + step
  if target < 1 or target > count then
    target = math.max(1, math.min(count, target))
    if target == cur then
      return
    end
  end
  navigation.select { index = target, jump = false, quiet = true }
  if util.is_aerial_buffer() then
    vim.api.nvim_win_set_cursor(0, { target, 0 })
  else
    require('config.keymaps').cursor_line_at_20()
  end
end

vim.keymap.set('n', 'm', function()
  jump_aerial(vim.v.count1)
end, { desc = 'Next outline item' })
vim.keymap.set('n', ',', function()
  jump_aerial(-vim.v.count1)
end, { desc = 'Previous outline item' })

-- Toggle the outline, the focus stays in the code
vim.keymap.set('n', '<leader>to', function()
  require('aerial').toggle { focus = false }
end, { desc = 'Toggle outline' })
