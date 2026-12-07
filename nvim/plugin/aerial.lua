-- Aerial - Code outline sidebar (functions and methods) on the right
local gh = function(r)
  return 'https://github.com/' .. r
end

vim.pack.add {
  gh 'stevearc/aerial.nvim',
}

require('aerial').setup {
  backends = { 'lsp', 'treesitter', 'markdown', 'man' },
  -- Show only functions, methods and constructors
  filter_kind = { 'Function', 'Method', 'Constructor' },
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
    win_opts = { winbar = '' },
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

-- Focus the outline, open it first if it is closed
vim.keymap.set('n', '<leader>l', function()
  local aerial = require 'aerial'
  if aerial.is_open() then
    aerial.focus()
  else
    aerial.open { focus = true }
  end
end, { desc = 'Focus outline' })

-- Toggle the outline, the focus stays in the code
vim.keymap.set('n', '<leader>to', function()
  require('aerial').toggle { focus = false }
end, { desc = 'Toggle outline' })
