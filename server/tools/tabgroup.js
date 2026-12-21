export default function register({ tool, z }) {
  tool('group_tabs', 'Add or remove tabs you opened with firefox_new_tab to/from the "Claude" tab group (new tabs are added automatically). Cannot add the user\'s own tabs; ask them to drag those in.', {
    tabIds: z.array(z.number().int()).optional().describe('Defaults to all tabs you opened.'),
    action: z.enum(['add', 'remove']),
  });
}
