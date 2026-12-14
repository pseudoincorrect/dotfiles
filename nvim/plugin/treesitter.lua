-- Treesitter - Highlight, edit, and navigate code
local gh = function(r)
  return 'https://github.com/' .. r
end

vim.pack.add {
  gh 'nvim-treesitter/nvim-treesitter',
  { src = gh 'nvim-treesitter/nvim-treesitter-textobjects', version = 'main' },
}

-- Install parsers (async)
local parsers = {
  'bash',
  'c',
  'diff',
  'go',
  'gotmpl',
  'helm',
  'html',
  'json',
  'lua',
  'luadoc',
  'markdown',
  'markdown_inline',
  'python',
  'query',
  'sql',
  'vim',
  'vimdoc',
  'yaml',
}
require('nvim-treesitter.install').install(parsers)

-- YAML Go templates (foo.yml.tpl): Neovim detects `.tpl` as smarty. The helm parser
-- highlights the `{{ }}` template actions and injects yaml in the rest of the file.
vim.filetype.add {
  pattern = {
    ['.*%.ya?ml%.tpl'] = 'helm',
    ['.*%.ya?ml%.gotmpl'] = 'helm',
  },
}

-- Enable treesitter highlighting and indentation for all filetypes with a parser
vim.api.nvim_create_autocmd('FileType', {
  callback = function(ev)
    pcall(vim.treesitter.start)
    if ev.match ~= 'ruby' then
      pcall(function()
        vim.bo[ev.buf].indentexpr = "v:lua.require'nvim-treesitter'.indentexpr()"
      end)
    end
  end,
})

-- Jump to the next / previous function that is not inside another function.
-- Uses the `textobjects` queries of nvim-treesitter-textobjects.
local function jump_top_function(forward)
  local ok, parser = pcall(vim.treesitter.get_parser, 0)
  if not ok or not parser then
    return
  end
  local query = vim.treesitter.query.get(parser:lang(), 'textobjects')
  if not query then
    return
  end
  local root = parser:parse()[1]:root()

  local nodes = {}
  for id, node in query:iter_captures(root, 0) do
    if query.captures[id] == 'function.outer' then
      nodes[#nodes + 1] = node
    end
  end

  local starts = {}
  for _, n in ipairs(nodes) do
    local top = true
    for _, o in ipairs(nodes) do
      -- Ignore nodes with the same range (some queries capture a node and its wrapper)
      local same = vim.deep_equal({ o:range() }, { n:range() })
      if not same and vim.treesitter.is_ancestor(o, n) then
        top = false
        break
      end
    end
    if top then
      local r, c = n:start()
      -- Put the cursor on the function name when it is on the first line. aerial selects
      -- a symbol only when the cursor is at or after its name, else it shows the previous one.
      local name = n:field('name')[1]
      if name then
        local nr, nc = name:start()
        if nr == r then
          c = nc
        end
      end
      starts[#starts + 1] = { r + 1, c }
    end
  end
  table.sort(starts, function(a, b)
    return a[1] < b[1] or (a[1] == b[1] and a[2] < b[2])
  end)

  local cur = vim.api.nvim_win_get_cursor(0)
  local target
  for i = forward and 1 or #starts, forward and #starts or 1, forward and 1 or -1 do
    local s = starts[i]
    local after = s[1] > cur[1] or (s[1] == cur[1] and s[2] > cur[2])
    local before = s[1] < cur[1] or (s[1] == cur[1] and s[2] < cur[2])
    if (forward and after) or (not forward and before) then
      target = s
      break
    end
  end
  if target then
    vim.cmd "normal! m'" -- add the jump to the jumplist
    vim.api.nvim_win_set_cursor(0, target)
    -- Function line at 20% of the window height from the top
    require('config.keymaps').cursor_line_at_20()
  end
end

vim.keymap.set('n', 'm', function()
  jump_top_function(true)
end, { desc = 'Next top-level function' })
vim.keymap.set('n', ',', function()
  jump_top_function(false)
end, { desc = 'Previous top-level function' })
