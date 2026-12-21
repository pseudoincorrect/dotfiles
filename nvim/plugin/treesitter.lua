-- Treesitter - Highlight, edit, and navigate code
local gh = function(r)
  return 'https://github.com/' .. r
end

vim.pack.add {
  gh 'nvim-treesitter/nvim-treesitter',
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
